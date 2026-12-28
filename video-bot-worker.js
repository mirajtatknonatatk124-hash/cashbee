// Secrets: BOT_TOKEN, ADMIN_ID, HOOK_SECRET | KV binding: KV | Cron: */2 * * * *
const api = (env, method, body) =>
  fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  }).then(r => r.json());

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "GET") {
      const miss = ["BOT_TOKEN", "ADMIN_ID", "HOOK_SECRET", "KV"].filter(k => !env[k]);
      if (miss.length) return new Response("Missing: " + miss.join(", "));
      if (url.pathname !== "/setup" || url.searchParams.get("key") !== env.HOOK_SECRET) return new Response("Bot worker is running");
      return Response.json(await api(env, "setWebhook", { url: url.origin, secret_token: env.HOOK_SECRET }));
    }
    if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.HOOK_SECRET) return new Response("no", { status: 403 });
    const m = (await req.json()).message;
    if (!m || m.chat.type !== "private") return new Response("ok");
    const chat = m.chat.id, say = text => api(env, "sendMessage", { chat_id: chat, text });
    const file = m.video || m.document;
    if (file && String(m.from.id) === env.ADMIN_ID) {
      const code = crypto.randomUUID().slice(0, 8);
      await env.KV.put("v:" + code, JSON.stringify({ id: file.file_id, type: m.video ? "video" : "document", name: m.caption || "" }));
      const me = await api(env, "getMe", {});
      await say(`অ্যাডমিন প্যানেলে ভিডিওর লিঙ্ক হিসেবে এটা দিন:\nhttps://t.me/${me.result.username}?start=${code}`);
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
    const list = await env.KV.list({ prefix: "d:", limit: 40 });
    for (const { name } of list.keys) {
      const [, due, chat, msg] = name.split(":");
      if (Number(due) > Date.now()) break;
      await api(env, "deleteMessage", { chat_id: chat, message_id: Number(msg) });
      await env.KV.delete(name);
    }
  }
};
