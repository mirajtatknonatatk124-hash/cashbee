/* ============================================================
   BD CASHBEE — Cloudflare Worker
   Secrets (Settings → Variables and Secrets → Secret):
     BOT_TOKEN       = BotFather থেকে নেওয়া নতুন টোকেন
     ADMIN_PASSWORD  = অ্যাডমিন প্যানেলের পাসওয়ার্ড
     FIREBASE_SA     = Firebase service account .json ফাইলের পুরো লেখা
   ============================================================ */

const DB = "https://bd-task-62a48-default-rtdb.firebaseio.com";
const enc = (s) => new TextEncoder().encode(s);
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS } });

async function hmac(keyBytes, msgBytes) {
  const k = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, msgBytes);
}

/* ---------- Telegram initData যাচাই ---------- */
async function checkInitData(initData, botToken) {
  try {
    const p = new URLSearchParams(String(initData || ""));
    const hash = p.get("hash");
    if (!hash) return null;
    p.delete("hash");
    const data = [...p.entries()].map(([k, v]) => k + "=" + v).sort().join("\n");
    const secret = await hmac(enc("WebAppData"), enc(botToken));
    const sig = hex(await hmac(secret, enc(data)));
    if (sig !== hash) return null;
    const age = Date.now() / 1000 - Number(p.get("auth_date") || 0);
    if (age > 3 * 86400) return null;
    const user = JSON.parse(p.get("user") || "null");
    if (!user || !user.id) return null;
    return { id: String(user.id), user };
  } catch (e) {
    return null;
  }
}

/* ---------- অ্যাডমিন টোকেন ---------- */
async function makeAdminToken(env) {
  const exp = Date.now() + 12 * 3600 * 1000;
  const sig = hex(await hmac(enc(env.ADMIN_PASSWORD), enc("admin." + exp)));
  return exp + "." + sig;
}
async function checkAdminToken(env, token) {
  try {
    const [exp, sig] = String(token || "").split(".");
    if (!exp || !sig || Number(exp) < Date.now()) return false;
    const good = hex(await hmac(enc(env.ADMIN_PASSWORD), enc("admin." + exp)));
    return safeEq(good, sig);
  } catch (e) {
    return false;
  }
}
function safeEq(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/* ---------- Telegram ---------- */
async function tgCall(env, method, body) {
  const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

/* ---------- Firebase (service account) ---------- */
let _tok = null, _tokExp = 0;
async function fbToken(env) {
  if (_tok && Date.now() < _tokExp - 60000) return _tok;
  const sa = JSON.parse(env.FIREBASE_SA);
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(enc(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claim = b64u(enc(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email",
    aud: "https://oauth2.googleapis.com/token",
    iat: now, exp: now + 3600,
  })));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = b64u(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc(head + "." + claim)));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + head + "." + claim + "." + sig,
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("fb auth failed");
  _tok = j.access_token;
  _tokExp = Date.now() + (j.expires_in || 3600) * 1000;
  return _tok;
}
async function fbGet(env, path, withEtag) {
  const t = await fbToken(env);
  const r = await fetch(DB + "/" + path + ".json?access_token=" + t, withEtag ? { headers: { "X-Firebase-ETag": "true" } } : {});
  const val = await r.json();
  return { val, etag: r.headers.get("ETag") };
}
async function fbPut(env, path, value, ifMatch) {
  const t = await fbToken(env);
  const h = { "Content-Type": "application/json" };
  if (ifMatch) h["if-match"] = ifMatch;
  const r = await fetch(DB + "/" + path + ".json?access_token=" + t, { method: "PUT", headers: h, body: JSON.stringify(value) });
  return r.ok;
}
async function fbPush(env, path, value) {
  const t = await fbToken(env);
  await fetch(DB + "/" + path + ".json?access_token=" + t, { method: "POST", body: JSON.stringify(value) });
}

/* ---------- চ্যানেল গেট ---------- */
function chanChatId(c) {
  const raw = String((c && c.chatId) || "").trim();
  if (raw) {
    if (/^-?\d+$/.test(raw)) return raw;
    const clean = raw.replace(/^@/, "").replace(/^https?:\/\/t\.me\//i, "").replace(/\/.*$/, "");
    if (clean) return "@" + clean;
  }
  const m = String((c && c.link) || "").match(/t\.me\/([A-Za-z0-9_]{4,})/);
  if (m && m[1].toLowerCase() !== "joinchat") return "@" + m[1];
  return "";
}
async function isMember(env, chat, uid) {
  const j = await tgCall(env, "getChatMember", { chat_id: chat, user_id: Number(uid) });
  if (!j || j.ok !== true) return { ok: false, member: false, desc: String((j && j.description) || "") };
  const st = String((j.result && j.result.status) || "");
  const mem = st === "creator" || st === "administrator" || st === "member" || (st === "restricted" && !!j.result.is_member);
  return { ok: true, member: mem, status: st };
}

/* ---------- রেফার বোনাস ---------- */
async function creditReferral(env, uid, user, refId) {
  const { val: cfg } = await fbGet(env, "config");
  const C = cfg || {};
  const bonus = Number(C.refReward != null ? C.refReward : 1) || 0;

  /* চ্যানেল গেট চালু থাকলে সব চ্যানেলে জয়েন লাগবে */
  const chans = (Array.isArray(C.channels) ? C.channels : Object.values(C.channels || {})).filter((c) => c && (c.chatId || c.link));
  if (C.channelsEnabled !== false && chans.length) {
    for (const c of chans) {
      const id = chanChatId(c);
      if (!id) continue;
      const m = await isMember(env, id, uid);
      if (!m.ok) return { ok: false, reason: "verify_failed" };
      if (!m.member) return { ok: false, reason: "not_member" };
    }
  }

  /* একজন ইউজারের জন্য একবারই */
  const g = await fbGet(env, "users/" + uid + "/refCredited", true);
  if (g.val === true) return { ok: true, already: true };
  if (!(await fbPut(env, "users/" + uid + "/refCredited", true, g.etag))) return { ok: true, already: true };

  /* রেফারারের ব্যালেন্স */
  let done = false;
  for (let i = 0; i < 6 && !done; i++) {
    const r = await fbGet(env, "users/" + refId, true);
    const u = r.val || {
      uid: refId, name: "User", username: "", photo: "", balance: 0, totalEarned: 0,
      refCount: 0, refEarned: 0, createdAt: Date.now(),
    };
    const r4 = (n) => Math.round(n * 10000) / 10000;
    u.refCount = (Number(u.refCount) || 0) + 1;
    u.refEarned = r4((Number(u.refEarned) || 0) + bonus);
    u.balance = r4((Number(u.balance) || 0) + bonus);
    u.totalEarned = r4((Number(u.totalEarned) || 0) + bonus);
    done = await fbPut(env, "users/" + refId, u, r.etag);
  }
  if (!done) {
    await fbPut(env, "users/" + uid + "/refCredited", null);
    return { ok: false, reason: "busy" };
  }

  const name = (user && user.first_name) || "User";
  await fbPut(env, "referrals/" + refId + "/" + uid, {
    uid, name, username: (user && user.username) || "", photo: (user && user.photo_url) || "", bonus, at: Date.now(),
  });
  await fbPush(env, "users/" + refId + "/history", {
    type: "referral", note: "রেফারেল বোনাস — " + name, amount: bonus, status: "done", time: Date.now(),
  });

  /* রেফারারকে বটে মেসেজ */
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const who = user && user.username
    ? '<a href="https://t.me/' + esc(user.username) + '">' + esc(name) + "</a>"
    : '<a href="tg://user?id=' + uid + '">' + esc(name) + "</a>";
  await tgCall(env, "sendMessage", {
    chat_id: refId, parse_mode: "HTML", disable_web_page_preview: true,
    text: "🎉 <b>নতুন রেফারেল</b>\n\nআপনার রেফার লিংকে একজন জয়েন করেছে ✨\n\n" +
      "🆔 <b>আইডি:</b> <code>" + uid + "</code>\n✨ <b>নাম:</b> " + who + "\n" +
      "💰 <b>বোনাস:</b> " + bonus + " টাকা\n\n💼 আপনার অ্যাকাউন্টে " + bonus + " টাকা জমা হয়েছে",
  });
  return { ok: true, bonus };
}

/* ---------- রাউটার ---------- */
export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (req.method !== "POST") return json({ ok: true, name: "cashbee-api" });
    const url = new URL(req.url);
    let b = {};
    try { b = await req.json(); } catch (e) {}

    try {
      /* চ্যানেল জয়েন চেক */
      if (url.pathname === "/member") {
        const me = await checkInitData(b.initData, env.BOT_TOKEN);
        if (!me) return json({ ok: false, desc: "unauthorized" });
        const chat = String(b.chat || "");
        if (!chat) return json({ ok: false, desc: "no chat" });
        const m = await isMember(env, chat, me.id);
        return json(m);
      }

      /* রেফার বোনাস */
      if (url.pathname === "/referral") {
        const me = await checkInitData(b.initData, env.BOT_TOKEN);
        if (!me) return json({ ok: false, reason: "unauthorized" });
        const refId = String(b.refId || "");
        if (!/^\d{5,15}$/.test(refId) || refId === me.id) return json({ ok: false, reason: "bad_ref" });
        return json(await creditReferral(env, me.id, me.user, refId));
      }

      /* অ্যাডমিন লগইন */
      if (url.pathname === "/admin-login") {
        const pass = String(b.password || "");
        if (env.ADMIN_PASSWORD && safeEq(pass, env.ADMIN_PASSWORD)) {
          return json({ ok: true, token: await makeAdminToken(env) });
        }
        await new Promise((r) => setTimeout(r, 1000));
        return json({ ok: false });
      }

      /* অ্যাডমিন মেসেজ/ব্রডকাস্ট */
      if (url.pathname === "/admin-send") {
        if (!(await checkAdminToken(env, b.token))) return json({ ok: false, desc: "unauthorized" }, 401);
        const body = { chat_id: String(b.chat_id || ""), parse_mode: "HTML", disable_web_page_preview: true };
        if (b.photo) { body.photo = b.photo; body.caption = b.text || ""; } else { body.text = b.text || ""; }
        if (Array.isArray(b.buttons) && b.buttons.length) {
          body.reply_markup = { inline_keyboard: b.buttons.map((x) => [{ text: x.name, url: x.url }]) };
        }
        const j = await tgCall(env, b.photo ? "sendPhoto" : "sendMessage", body);
        return json({ ok: !!(j && j.ok) });
      }
    } catch (e) {
      return json({ ok: false, reason: "server_error" }, 500);
    }
    return json({ ok: false, reason: "not_found" }, 404);
  },
};
