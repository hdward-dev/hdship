/**
 * telegram — channel adapter for hdshipd.
 *
 * Pull mode: long-polls getUpdates for inbound messages, sendMessage for replies.
 * Every adapter is a module in a channel directory; hdshipd loads it at boot and
 * calls start(ctx) / send(ctx, row, text). No core file needs to change.
 *
 * Config: config.json → channels.telegram
 *   { "enabled": true, "token": "123456:abc..." }
 */
export const meta = {
  name: "telegram",
  description: "Telegram bot: getUpdates long-poll in, sendMessage out",
  mode: "pull",
  version: "1.0.0",
};

const API = "https://api.telegram.org";

export async function start(ctx) {
  const token = ctx.config.token;
  if (!token) {
    ctx.log("no token (channels.telegram.token) — adapter idle");
    return;
  }

  ctx.log("long-poll started");
  let offset = 0;

  for (;;) {
    if (ctx.signal.aborted) return ctx.log("aborted");

    try {
      const r = await fetch(
        `${API}/bot${token}/getUpdates?timeout=50&offset=${offset}&allowed_updates=%5B%22message%22%5D`,
        { signal: AbortSignal.any([AbortSignal.timeout(70_000), ctx.signal]) },
      );
      const j = await r.json();

      if (!j.ok) {
        ctx.warn(`getUpdates: ${j.description ?? r.status}`);
        await pause(3000, ctx.signal);
        continue;
      }

      for (const u of j.result ?? []) {
        offset = u.update_id + 1;
        const m = u.message;
        if (!m?.text) continue;
        const thread = String(m.chat.id);
        ctx.log(`in ← ${thread}: ${m.text.slice(0, 60)}`);
        ctx.ingest({
          thread,
          body: m.text,
          title: m.from?.username ?? thread,
          idempotency_key: `tg:${u.update_id}`,
        });
      }
    } catch (e) {
      if (ctx.signal.aborted) return ctx.log("aborted");
      // A 70s poll timeout is normal, not an error.
      if (!/abort|timeout/i.test(e.message)) ctx.warn(`poll: ${e.message}`);
      await pause(3000, ctx.signal);
    }
  }
}

export async function send(ctx, row, text) {
  const token = ctx.config.token;
  if (!token) return ctx.warn("send skipped: no token");

  const body = text.length > 4000 ? text.slice(0, 4000) + "\n…(truncated)" : text;
  const r = await fetch(`${API}/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: row.thread, text: body }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) ctx.warn(`sendMessage ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

/** Sleep that returns early when the daemon shuts down. */
function pause(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  });
}