// Secrets: BOT_TOKEN, ADMIN_ID, HOOK_SECRET | KV binding: KV | Cron: */2 * * * *
const api = (env, method, body) =>
  fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  }).then(r => r.json());

const FB_KEY = "AIzaSyDMmb3OYuFS4msWLUkriqvWirTG62WMnuc", FB_DB = "https://bd-vexo-default-rtdb.asia-southeast1.firebasedatabase.app";
async function publish(env, video) {
  const a = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + FB_KEY, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: env.FB_EMAIL, password: env.FB_PASSWORD, returnSecureToken: true })
  }).then(r => r.json());
  if (!a.idToken) return false;
  const r = await fetch(`${FB_DB}/vbot/videos.json?auth=${a.idToken}`, { method: "POST", body: JSON.stringify(video) });
  return r.ok;
}
async function thumbOf(env, file) {
  const t = file.thumbnail || file.thumb;
  if (!t) return "";
  const f = await api(env, "getFile", { file_id: t.file_id });
  if (!f.ok) return "";
  const buf = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`).then(r => r.arrayBuffer());
  return "data:image/jpeg;base64," + btoa(String.fromCharCode(...new Uint8Array(buf)));
}

const CORS = { "Access-Control-Allow-Origin": "*" };
const json = o => Response.json(o, { headers: CORS });
const withToken = async env => ({ ...env, BOT_TOKEN: (await env.KV.get("token")) || env.BOT_TOKEN });

const enc = new TextEncoder();
const hmac = async (key, data) => new Uint8Array(await crypto.subtle.sign("HMAC",
  await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(data)));
async function saveUser(env, u) {
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ").slice(0, 60) + (u.username ? " @" + u.username : "");
  const old = await env.KV.getWithMetadata("u:" + u.id);
  if (!old.metadata) await env.KV.put("u:" + u.id, "1", { metadata: { name } });
}
async function visit(req, env) {
  const p = new URLSearchParams(String((await req.formData()).get("initData") || ""));
  const hash = p.get("hash"); p.delete("hash");
  const data = [...p].map(([k, v]) => k + "=" + v).sort().join("\n");
  const sig = await hmac(await hmac(enc.encode("WebAppData"), env.BOT_TOKEN), data);
  if ([...sig].map(b => b.toString(16).padStart(2, "0")).join("") !== hash) return json({ ok: false });
  const user = JSON.parse(p.get("user"));
  await saveUser(env, user);
  const c = await api(env, "getChatMember", { chat_id: "@" + String((await fetch(FB_DB + "/vbot/settings/channelLink.json").then(r => r.json())) || "BD_TASK_ZONE").replace(/\/+$/, "").split("/").pop().replace("@", ""), user_id: user.id });
  const member = c.ok ? ["creator", "administrator", "member"].includes(c.result.status) || c.result.is_member === true : null;
  return json({ ok: true, member });
}

async function panel(req, env, url) {
  const f = await req.formData();
  const who = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + FB_KEY, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: f.get("idToken") })
  }).then(r => r.json());
  const email = who.users?.[0]?.email;
  if (!email || email.toLowerCase() !== String(env.FB_EMAIL).toLowerCase()) return json({ ok: false, error: "অনুমতি নেই" });
  if (url.pathname === "/users") {
    let count = 0, cursor, page; const names = [];
    do { page = await env.KV.list({ prefix: "u:", cursor }); count += page.keys.length; for (const k of page.keys) if (names.length < 500) names.push((k.metadata?.name || "নাম নেই") + " (" + k.name.slice(2) + ")"); cursor = page.cursor; } while (!page.list_complete);
    return json({ ok: true, count, names });
  }
  if (url.pathname === "/token") {
    const token = String(f.get("token") || "").trim();
    if (!/^\d+:[\w-]{30,}$/.test(token)) return json({ ok: false, error: "টোকেন সঠিক নয়" });
    const next = { ...env, BOT_TOKEN: token };
    const hook = await api(next, "setWebhook", { url: url.origin, secret_token: env.HOOK_SECRET });
    if (!hook.ok) return json({ ok: false, error: hook.description });
    await env.KV.put("token", token);
    const me = await api(next, "getMe", {});
    return json({ ok: true, name: me.result.username });
  }
  if (url.pathname === "/send") {
    const text = String(f.get("text") || ""), photo = f.get("photo");
    let fileId = f.get("fileId") || "", sent = 0;
    const page = await env.KV.list({ prefix: "u:", limit: 20, cursor: f.get("cursor") || undefined });
    for (const { name } of page.keys) {
      const chat = name.slice(2);
      let r;
      if (photo && !fileId) {
        const body = new FormData();
        body.set("chat_id", chat); body.set("caption", text); body.set("photo", photo, "photo.jpg");
        r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: "POST", body }).then(x => x.json());
        if (r.ok) fileId = r.result.photo.at(-1).file_id;
      } else {
        r = await api(env, fileId ? "sendPhoto" : "sendMessage", fileId ? { chat_id: chat, photo: fileId, caption: text } : { chat_id: chat, text });
      }
      if (r.ok) sent++;
    }
    return json({ ok: true, sent, fileId, cursor: page.list_complete ? "" : page.cursor });
  }
  return json({ ok: false, error: "unknown" });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    env = await withToken(env);
    if (req.method === "POST" && ["/users", "/token", "/send"].includes(url.pathname)) return panel(req, env, url);
    if (req.method === "POST" && url.pathname === "/visit") return visit(req, env);
    if (req.method === "GET") {
      const miss = ["BOT_TOKEN", "ADMIN_ID", "HOOK_SECRET", "KV"].filter(k => !env[k]);
      if (miss.length) return new Response("Missing: " + miss.join(", "));
      if (url.pathname !== "/setup" || url.searchParams.get("key") !== env.HOOK_SECRET) return new Response("Bot worker is running");
      return Response.json(await api(env, "setWebhook", { url: url.origin, secret_token: env.HOOK_SECRET }));
    }
    if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.HOOK_SECRET) return new Response("no", { status: 403 });
    const m = (await req.json()).message;
    if (!m || m.chat.type !== "private") return new Response("ok");
    await saveUser(env, m.from);
    const chat = m.chat.id, say = text => api(env, "sendMessage", { chat_id: chat, text });
    const file = m.video || m.document;
    const admin = String(m.from.id) === env.ADMIN_ID;
    if (admin && m.text === "/stats") {
      const s = (await fetch(FB_DB + "/vbot/views.json").then(r => r.json())) || {};
      const views = Object.entries(s).filter(([k]) => k !== "users" && !k.startsWith("u_") && k !== "ads" && !/_r\d$/.test(k)).reduce((t, [, n]) => t + n, 0);
      await say(`👥 মোট ইউজার: ${s.users || 0}\n👁 মোট ভিউ: ${views}`);
      return new Response("ok");
    }
    if (admin && m.text && !m.text.startsWith("/")) {
      await env.KV.put("title", m.text, { expirationTtl: 3600 });
      await say("✅ টাইটেল রাখা হলো। এবার ভিডিওটা পাঠান।");
      return new Response("ok");
    }
    if (file && String(m.from.id) === env.ADMIN_ID) {
      const code = crypto.randomUUID().slice(0, 8);
      const title = m.caption || (await env.KV.get("title")) || "নতুন ভিডিও";
      await env.KV.put("v:" + code, JSON.stringify({ id: file.file_id, type: m.video ? "video" : "document", name: title }));
      await env.KV.delete("title");
      const me = await api(env, "getMe", {});
      const link = `https://t.me/${me.result.username}?start=${code}`;
      const done = env.FB_EMAIL && await publish(env, { title, url: link, thumb: await thumbOf(env, file), cat: "" });
      await say(done ? `✅ অ্যাপে পোস্ট হয়ে গেছে: ${title}` : `অটো পোস্ট হয়নি। অ্যাডমিন প্যানেলে এই লিঙ্ক দিন:\n${link}`);
      return new Response("ok");
    }
    const code = (m.text || "").split(" ")[1];
    const v = code && await env.KV.get("v:" + code, "json");
    if (!v) { await say("ভিডিও পেতে অ্যাপ থেকে লিঙ্কে চাপুন।\nআপনার ID: " + m.from.id); return new Response("ok"); }
    const sent = await api(env, v.type === "video" ? "sendVideo" : "sendDocument", {
      chat_id: chat, [v.type]: v.id, protect_content: true,
      caption: `${v.name}\n\n⏳ ৩০ মিনিট পর ভিডিওটি মুছে যাবে।`
    });
    if (sent.ok) await env.KV.put(`d:${Date.now() + 30 * 60000}:${chat}:${sent.result.message_id}`, "1");
    return new Response("ok");
  },

  async scheduled(event, env) {
    env = await withToken(env);
    const list = await env.KV.list({ prefix: "d:", limit: 40 });
    for (const { name } of list.keys) {
      const [, due, chat, msg] = name.split(":");
      if (Number(due) > Date.now()) break;
      await api(env, "deleteMessage", { chat_id: chat, message_id: Number(msg) });
      await env.KV.delete(name);
    }
  }
};
