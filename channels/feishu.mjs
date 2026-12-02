/**
 * feishu — channel adapter for hdshipd (Feishu / Lark).
 *
 * Inbound uses Feishu's **long connection** (WebSocket): no public URL, no
 * tunnel. That needs the official SDK for the protobuf framing, so it is an
 * optional dependency vendored beside the core. Everything else — auth, bot
 * identity, sending, cards, attachments, history — is our own fetch code, so
 * replies keep working even without the SDK.
 *
 * Config: config.json → channels.feishu
 *   {
 *     "enabled": true,
 *     "appId": "cli_xxx", "appSecret": "xxx",
 *     "domain": "feishu",              // feishu | lark
 *     "allowedOpenIds": [],            // empty = accept anyone
 *     "mentionOnly": true,             // groups: only when @-mentioned
 *     "chunkChars": 4000,              // split long text replies
 *     "stream": true,                  // live card while the pane works
 *     "attachments": true,             // download image/file into the workspace
 *     "maxAttachmentMb": 20,
 *     "historyMessages": 0             // >0 = prepend this many recent messages
 *   }
 *
 * Design notes borrowed from @xmanrui/dsh-im (MIT), which solved these first:
 *   - conversationKey(): p2p is keyed per peer and never split by thread_id, or
 *     an answer typed inside a thread loses the question asked in the main
 *     window. Groups split per topic thread.
 *   - strip @-mentions by `mentions[].key`, never by regex.
 *   - reply onto parent_id/root_id so answers thread instead of restarting.
 *   - sender allowlist as a default-deny gate.
 */
export const meta = {
  name: "feishu",
  description: "Feishu/Lark bot: long-connection events, live cards, attachments, history",
  mode: "pull",
  version: "2.0.0",
};

const SDK_PKG = "@larksuiteoapi/node-sdk";
const ORIGIN = { feishu: "https://open.feishu.cn", lark: "https://open.larksuite.com" };
const CARD_BODY_MAX = 2800; // card markdown element stays readable at this size

// ── helpers ──────────────────────────────────────────────────────────────────

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : "");
const first = (...vals) => vals.map(str).find(Boolean) ?? "";
const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

function describe(err) {
  if (!err) return "unknown error";
  const body = err.response?.data;
  if (body && typeof body === "object") return `${body.code ?? "?"}: ${body.msg ?? ""}`.trim();
  return err.message ?? String(err);
}

/**
 * conversationKey — the single most important decision for a chat bot.
 * p2p: one key per peer, thread_id deliberately ignored.
 * group: one key per chat, split per topic thread when the chat has one.
 */
export function conversationKey(ev) {
  const msg = ev.message ?? {};
  const openId = first(ev.sender?.sender_id?.open_id, ev.sender?.sender_id?.user_id);

  if (msg.chat_type === "p2p") return openId ? `p2p:${openId}` : "p2p:unknown";

  const chatId = str(msg.chat_id) || "unknown";
  const threadId = str(msg.thread_id);
  return threadId ? `group:${chatId}:thread:${threadId}` : `group:${chatId}`;
}

/** A thread key carries its own addressing: p2p → open_id, group → chat_id. */
export function receiveTargetOf(thread) {
  const t = String(thread ?? "");
  const p2p = t.startsWith("p2p:");
  const id = t.replace(/^p2p:/, "").replace(/^group:/, "").replace(/:thread:.*$/, "");
  return { receiveIdType: p2p ? "open_id" : "chat_id", receiveId: id || t, thread: t, p2p };
}

/** Strip @-mentions by their placeholder key, exactly as Feishu encodes them. */
function withoutMentions(text, ev) {
  let out = typeof text === "string" ? text : "";
  for (const m of ev.message?.mentions ?? []) {
    if (str(m?.key)) out = out.replaceAll(m.key, "");
  }
  return out.trim();
}

function parseContent(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;
  try {
    const j = JSON.parse(raw);
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}

/**
 * A post payload arrives in two shapes:
 *   flat     {title, content:[[...]]}
 *   wrapped  {zh_cn:{title, content:[[...]]}}
 * The event stream tends to wrap, the REST read of the same message does not.
 * Picking `Object.values(content)[0]` looked right and was wrong: on a flat
 * payload that is the title string, which is usually empty, so a message that
 * was only an image plus caption came out completely blank.
 */
function postRoot(content) {
  if (!content || typeof content !== "object") return null;
  if (Array.isArray(content.content)) return content;
  for (const key of ["zh_cn", "en_us", "ja_jp"]) {
    if (content[key] && typeof content[key] === "object") return content[key];
  }
  for (const value of Object.values(content)) {
    if (value && typeof value === "object" && Array.isArray(value.content)) return value;
  }
  return content;
}

/** "post" (rich text) is a nested run list; flatten it, keep links, drop images. */
function flattenPost(content) {
  const root = postRoot(content);
  const lines = Array.isArray(root?.content) ? root.content : [];
  const out = [];
  if (str(root?.title)) out.push(str(root.title));
  for (const line of lines) {
    if (!Array.isArray(line)) continue;
    const joined = line
      .map((node) => {
        if (node?.tag === "text") return String(node.text ?? "");
        if (node?.tag === "a") return `${node.text ?? ""} ${node.href ?? ""}`.trim();
        return ""; // at / img / media placeholders
      })
      .join("")
      .trim();
    if (joined) out.push(joined);
  }
  return out.join("\n");
}

export function textOf(ev) {
  const type = str(ev.message?.message_type);
  const content = parseContent(ev.message?.content);
  if (!content) return "";
  if (type === "text") return withoutMentions(content.text, ev);
  if (type === "post") return withoutMentions(flattenPost(content), ev);
  // Attachment-only messages still carry a caption in `content.text` sometimes.
  if (type === "image" || type === "file" || type === "audio" || type === "media") {
    return str(content.text);
  }
  return "";
}

const MIME_EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
  "audio/ogg": ".ogg", "audio/opus": ".opus", "video/mp4": ".mp4", "application/pdf": ".pdf" };

function extFor(mime, fallback = "") {
  const base = String(mime ?? "").split(";")[0].trim().toLowerCase();
  return MIME_EXT[base] ?? fallback;
}

export function splitForSend(text, limit) {
  const max = Math.max(500, num(limit, 4000));
  if (text.length <= max) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) chunks.push(rest);
  return chunks.map((c, i) => (chunks.length > 1 ? `(${i + 1}/${chunks.length})\n${c}` : c));
}

/** Minimal card: one markdown element, updatable so we can patch it in place. */
export function cardJson(title, markdown) {
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: String(title ?? "").slice(0, 80) },
      template: "blue",
    },
    body: {
      elements: [{ tag: "markdown", content: String(markdown ?? "").slice(-CARD_BODY_MAX) }],
    },
  };
}

// ── runtime (one per loaded module instance) ─────────────────────────────────

let RT = null;
/** chats we were told to ignore; logs the reason once, not per message. */
const muted = new Set();

/** Rows whose result already went out. A late progress tick must not reopen a
 * card that was just finalised (the agent can post its result before its turn
 * ends, so the core stops the poller — this is the adapter's own belt). */
const finishedRows = new Set();

function restFor(ctx) {
  if (RT && RT.id === ctx.id) return RT.rest;
  const appId = first(ctx.config.appId, ctx.config.app_id);
  const appSecret = first(ctx.config.appSecret, ctx.config.app_secret);
  if (!appId || !appSecret) return null;
  const origin = ORIGIN[ctx.config.domain === "lark" ? "lark" : "feishu"];
  RT = { id: ctx.id, rest: makeRest({ origin, appId, appSecret }), ctx };
  return RT.rest;
}

// ── inbound ──────────────────────────────────────────────────────────────────

export async function start(ctx) {
  const appId = first(ctx.config.appId, ctx.config.app_id);
  const appSecret = first(ctx.config.appSecret, ctx.config.app_secret);
  if (!appId || !appSecret) {
    ctx.log("no appId/appSecret in channels.feishu — adapter idle");
    return;
  }

  let sdk;
  try {
    sdk = await import(SDK_PKG);
  } catch (e) {
    ctx.warn(`feishu SDK missing (${e.code ?? e.message}); install with: cd ~/.local/lib/hdshipd && npm i ${SDK_PKG}`);
    return;
  }

  const domain = ctx.config.domain === "lark" ? "lark" : "feishu";
  const origin = ORIGIN[domain];
  const rest = restFor(ctx);
  const loggerLevel = sdk.LoggerLevel.warn;

  let botOpenId = "";
  try {
    const info = await rest.botInfo();
    botOpenId = str(info?.bot?.open_id);
    ctx.log(`authenticated on ${domain} as ${str(info?.bot?.app_name) || "bot"}${botOpenId ? ` (${botOpenId.slice(0, 12)}…)` : ""}`);
  } catch (e) {
    ctx.warn(`authentication failed: ${describe(e)} — check appId/appSecret/domain`);
    return;
  }

  // Say out loud what the group gate will accept, so "did it pick up my change"
  // is answered by the log instead of by faith.
  const loaded = mentionTriggers(ctx, botOpenId);
  ctx.log(`mention gate: mentionOnly=${ctx.config.mentionOnly !== false} ` +
    `triggers=${[...loaded].map((t) => t.slice(-6)).join(",") || "(none)"} ` +
    `(bot + mentionOpenIds→allowedOpenIds)`);

  const noSenderGate = (ctx.config.allowedOpenIds ?? []).map(str).filter(Boolean).length === 0;
  const policies = ctx.config.chatPolicies ?? {};
  const summary = Object.entries(policies)
    .map(([id, p]) => `${String(id).slice(-6)}=${p?.mentionOnly === false ? "all-msgs" : "mention-only"}`)
    .join(" ");
  const off = Object.entries(policies).filter(([, p]) => p?.enabled === false).map(([id]) => String(id).slice(-6));
  ctx.log(`chat policies: ${summary || "(none — global default)"} | default mentionOnly=${ctx.config.mentionOnly !== false}` +
    (off.length ? ` | not listening: ${off.join(",")}` : ""));

  if (ctx.config.mentionOnly === false) {
    ctx.warn("OPEN GATE (global): mentionOnly=false — every chat takes every message");
  }
  for (const [id, p] of Object.entries(policies)) {
    if (p?.mentionOnly !== false) continue;
    const gate = (p.allowedOpenIds ?? ctx.config.allowedOpenIds ?? []).length;
    ctx.warn(`OPEN GATE for chat …${String(id).slice(-6)}: takes all messages` +
      (gate ? `, sender allowlist ${gate}` : ", any sender"));
  }
  if (noSenderGate && ctx.config.mentionOnly !== false) {
    ctx.log("sender gate: off globally (allowedOpenIds empty) — any member of an addressed chat may drive it");
  }

  const onMessage = (raw) => {
    handleMessage(ctx, rest, botOpenId, raw).catch((e) => ctx.warn(`event: ${describe(e)}`));
  };

  const dispatcher = new sdk.EventDispatcher({ loggerLevel }).register({
    "im.message.receive_v1": onMessage,
    // Registered as no-ops so the SDK stops warning about unhandled events the
    // console subscribes to. We only act on inbound messages.
    "im.message.reaction.created_v1": () => undefined,
    "im.message.reaction.deleted_v1": () => undefined,
    "im.message.message_read_v1": () => undefined,
    "im.chat.access_event.bot_p2p_chat_entered_v1": () => undefined,
    "im.chat.member.bot.added_v1": () => undefined,
  });

  // The SDK's `domain` must be a Domain enum or a base URL. A bare "feishu"
  // falls through formatDomain() unchanged and yields
  // `feishu/callback/ws/endpoint` → "Invalid URL" on reconnect. Pass the URL.
  const ws = new sdk.WSClient({ appId, appSecret, domain: origin, loggerLevel, autoReconnect: true });
  ctx.log("long connection starting");

  try {
    await ws.start({ eventDispatcher: dispatcher });
    ctx.log("long connection ready");
  } catch (e) {
    ctx.warn(`long connection failed: ${describe(e)}`);
    return;
  }

  await new Promise((resolve) => {
    if (ctx.signal.aborted) return resolve();
    ctx.signal.addEventListener("abort", resolve, { once: true });
  });
  try { ws.close?.(); } catch { /* already closed */ }
  ctx.log("aborted cleanly");
}

/** A short, human label for the conversation, used as the pane/tab name. */
async function chatLabel(ctx, rest, msg, senderOpenId) {
  const chatId = str(msg.chat_id);

  if (msg.chat_type === "p2p") {
    // The peer's display name needs the contact scope; the id tail is honest
    // and always available.
    const tail = (senderOpenId || chatId || "unknown").slice(-6);
    return `p2p-${tail}`;
  }

  const key = `chatname:${chatId}`;
  const cached = str(ctx.kv.get(key));
  if (cached) return cached;

  try {
    const j = await rest.chatInfo(chatId);
    const name = str(j?.data?.name);
    if (name) {
      ctx.kv.set(key, name);
      return name;
    }
  } catch (e) {
    ctx.log(`chat info unavailable for ${chatId} (${describe(e)})`);
  }
  return `group-${chatId.slice(-6)}`;
}

/**
 * Which open_ids count as "someone is talking to us".
 * The bot itself always counts; so does anyone in `mentionOpenIds`, which
 * defaults to `allowedOpenIds` — a bot in a work group should react when a
 * colleague @-mentions you, not only when they @-mention the bot.
 */
export function mentionTriggers(ctx, botOpenId) {
  const set = new Set();
  if (str(botOpenId)) set.add(str(botOpenId));
  for (const id of ctx.config.mentionOpenIds ?? ctx.config.allowedOpenIds ?? []) {
    const v = str(id);
    if (v) set.add(v);
  }
  return set;
}

/**
 * Which gate applies to one chat. A per-chat entry wins over the global default,
 * because "take everything" is usually wanted in one working group and nowhere
 * else — a department-wide group needs it, a support group does not.
 *
 *   "chatPolicies": {
 *     "oc_aaa": { "mentionOnly": false },            // take all messages
 *     "oc_bbb": { "mentionOnly": true,               // only when addressed
 *                  "allowedOpenIds": ["ou_x"] }     // and only from these senders
 *   }
 */
export function chatPolicy(ctx, chatId) {
  const entry = (ctx.config.chatPolicies ?? {})[String(chatId ?? "")] ?? {};
  // A chat can be switched off entirely — not "only when addressed", but "do
  // not listen here at all". Useful for busy groups the bot was added to for
  // other reasons, or where another bot already answers.
  const enabled = entry.enabled !== false;
  const mentionOnly = entry.mentionOnly !== undefined
    ? entry.mentionOnly !== false
    : ctx.config.mentionOnly !== false;
  const allowedOpenIds = (entry.allowedOpenIds ?? ctx.config.allowedOpenIds ?? [])
    .map(str).filter(Boolean);
  return { enabled, mentionOnly, allowedOpenIds };
}

export function isAddressed(ev, triggers) {
  const mentions = ev?.message?.mentions ?? [];
  if (mentions.length === 0) return false;
  // No trigger list means we cannot tell, and Feishu only delivers group
  // messages to us when someone is addressed — so accept any mention.
  if (!triggers || triggers.size === 0) return true;
  return mentions.some((m) => {
    const id = str(m?.id?.open_id) || str(m?.id?.user_id);
    return Boolean(id) && triggers.has(id);
  });
}

/** "name:idtail …" so an ignored message explains itself in the log. */
function describeMentions(msg) {
  const ms = msg.mentions ?? [];
  if (ms.length === 0) return "[]";
  return `[${ms.map((m) => `${str(m?.name) || "?"}:${(str(m?.id?.open_id) || str(m?.id?.user_id) || "?").slice(-6)}`).join(" ")}]`;
}

async function handleMessage(ctx, rest, botOpenId, raw) {
  const ev = raw?.event ?? raw;
  const msg = ev?.message ?? {};
  const messageId = str(msg.message_id);
  if (!messageId) return;

  if (ev.sender?.sender_type === "app") return; // our own sends echo back

  const senderOpenId = first(ev.sender?.sender_id?.open_id, ev.sender?.sender_id?.user_id);
  const policy = chatPolicy(ctx, msg.chat_id);
  if (!policy.enabled) {
    // Silent by design: say it once per chat per process, not per message.
    if (!muted.has(String(msg.chat_id))) {
      muted.add(String(msg.chat_id));
      ctx.log(`chat ${str(msg.chat_id)} is disabled in chatPolicies — ignoring it from now on`);
    }
    return;
  }
  if (policy.allowedOpenIds.length > 0 && !policy.allowedOpenIds.includes(senderOpenId)) {
    ctx.log(`ignored ${senderOpenId || "unknown sender"} (not in allowedOpenIds for ${str(msg.chat_id).slice(-6) || "this chat"})`);
    return;
  }

  const triggers = mentionTriggers(ctx, botOpenId);
  const isGroup = msg.chat_type !== "p2p";
  if (isGroup && policy.mentionOnly && !isAddressed(ev, triggers)) {
    // Enough detail to tell "nobody was @-ed" from "the @ payload is missing":
    // id, type, mention count and a body preview in one line.
    const preview = (textOf(ev) || "(no text)").slice(0, 60).replace(/\n/g, " ");
    ctx.log(`ignored group message in ${str(msg.chat_id)}\n` +
      `    id=${str(msg.message_id)} type=${str(msg.message_type) || "?"} ` +
      `mentions=${describeMentions(msg)} triggers=${[...triggers].map((t) => t.slice(-6)).join(",") || "(none)"}\n` +
      `    body="${preview}"`);
    return;
  }

  const text = textOf(ev);
  const files = ctx.config.attachments === false
    ? []
    : await collectAttachments(ctx, rest, msg).catch((e) => {
      ctx.warn(`attachment failed: ${describe(e)}`);
      return [];
    });

  if (!text && files.length === 0) {
    const preview = String(msg.content ?? "").slice(0, 300);
    ctx.warn(`ignored ${str(msg.message_type) || "unknown"} message ${messageId} (no text, no attachment): ${preview}`);
    return;
  }

  const history = await historyBlock(ctx, rest, msg, messageId).catch((e) => {
    ctx.warn(`history failed: ${describe(e)}`);
    return { text: "", items: [] };
  });

  // Screenshots that *are* the question usually arrive in the thread without an
  // @, so no event ever reaches us for them — pull them from the thread window.
  const historyFiles = await collectHistoryAttachments(ctx, rest, history.items, messageId, 6)
    .catch((e) => { ctx.warn(`history attachments failed: ${describe(e)}`); return []; });

  const thread = conversationKey(ev);
  ctx.kv.set(`conv:${thread}`, messageId);
  const label = await chatLabel(ctx, rest, msg, senderOpenId).catch(() => thread.slice(0, 16));

  const allFiles = [...files, ...historyFiles];
  const attached = allFiles.map((f) => `[附件] ${f.path} (${f.kind}, ${f.size} B)`).join("\n");
  const body = [
    history.root ? `--- 话题（这条线程在说什么）---\n${history.root}\n--- 以上为话题 ---` : "",
    history.text ? `--- 该会话最近消息 ---\n${history.text}\n--- 以上为历史 ---` : "",
    text || "(用户只发送了附件)",
    attached,
  ].filter(Boolean).join("\n\n");

  ctx.log(`in ← ${thread}: ${(text || "(附件)").slice(0, 50).replace(/\n/g, " ")}` +
    `${allFiles.length ? ` +${allFiles.length} file(s)` : ""}` +
    `${history.items.length ? ` [${history.items.length} context msg]` : ""}` +
    `${isGroup ? `  提及=${describeMentions(msg)}` : ""}`);

  const accepted = ctx.ingest({
    thread,
    body,
    title: label,
    idempotency_key: `feishu:${messageId}`,
  });
  // A rejected ingest used to vanish silently: the platform got no ack from us
  // and the operator saw nothing in the log. Say why.
  if (accepted && accepted.ok === false) {
    ctx.warn(`message ${messageId} rejected: ${accepted.error ?? `status ${accepted.status}`}`);
  } else if (accepted?.duplicate) {
    ctx.log(`message ${messageId} already handled (${accepted.id}, ${accepted.state})`);
  }
}

/** Pull image/file/audio/video resources into the workspace via ctx.files. */
/** File references in one message, whatever shape it arrived in (event or REST item). */
export function attachmentKeysOf(raw) {
  const m = raw?.message
    ? { message_id: raw.message.message_id, msg_type: raw.message.message_type, content: raw.message.content }
    : { message_id: raw?.message_id, msg_type: raw?.msg_type, content: raw?.body?.content };
  const type = str(m.msg_type);
  const content = parseContent(m.content) ?? {};
  const out = [];
  const push = (key, kind, name, mime, resourceType) => {
    if (str(key)) out.push({ key: str(key), kind, name: str(name), mime: str(mime), resourceType });
  };

  if (type === "image") push(content.image_key, "image", "", "image/png", "image");
  else if (type === "file") push(content.file_key, "file", content.file_name, "", "file");
  else if (type === "audio") push(content.file_key, "audio", "voice.opus", "audio/opus", "file");
  else if (type === "media") push(content.file_key, "video", content.file_name ?? "video.mp4", "", "file");
  else if (type === "post") {
    const root = postRoot(content);
    for (const node of (Array.isArray(root?.content) ? root.content : []).flat()) {
      if (node?.tag === "img") push(node.image_key, "image", "", "image/png", "image");
    }
  }
  return out;
}

/** Download and file every attachment of one message. */
async function downloadAttachments(ctx, rest, messageId, refs) {
  const maxBytes = num(ctx.config.maxAttachmentMb, 20) * 1024 * 1024;
  const saved = [];
  for (const ref of refs) {
    try {
      const { buffer, contentType } = await rest.downloadResource(messageId, ref.key, ref.resourceType, maxBytes);
      const realMime = str(contentType) || ref.mime;
      const base = ref.name || `${ref.kind}-${ref.key.slice(-8)}${extFor(realMime)}`;
      const hit = ctx.files.save({ messageId, kind: ref.kind, sourceKey: ref.key, mime: realMime, buffer, name: base });
      saved.push({ ...hit, kind: ref.kind });
    } catch (e) {
      ctx.warn(`attachment ${ref.key.slice(-8)} of ${messageId} failed: ${describe(e)}`);
    }
  }
  return saved;
}

async function collectAttachments(ctx, rest, msg) {
  return downloadAttachments(ctx, rest, str(msg.message_id), attachmentKeysOf({ message: msg }));
}

/**
 * Attachments referenced by recent messages in the same thread. The screenshots
 * that *are* the question are usually posted without an @, so they never reach
 * us as events — but they do reach us here.
 */
async function collectHistoryAttachments(ctx, rest, items, currentMessageId, budget = 6) {
  if (ctx.config.historyAttachments === false) return [];
  const saved = [];
  for (const item of items) {
    if (saved.length >= budget) break;
    const id = str(item?.message_id);
    if (!id || id === currentMessageId) continue;
    const refs = attachmentKeysOf(item);
    if (refs.length === 0) continue;
    const got = await downloadAttachments(ctx, rest, id, refs.slice(0, budget - saved.length));
    saved.push(...got);
  }
  return saved;
}
/**
 * Context for the current message.
 *
 * In a topic group the unit of context is the THREAD: chat-scoped history there
 * returns *other* conversations, which is worse than no context at all.
 *
 * The window has to cover BOTH ends of a thread, because they carry different
 * things: the root says what the thread is about and the screenshots are usually
 * posted right after it, while the newest messages hold the question being
 * answered. Taking only the newest N silently dropped the screenshots; taking
 * only the oldest lost the question.
 *
 * Returns { root, text, items }:
 *   root  — one line for the thread's first message, or ""
 *   text  — newest `historyMessages` lines, current message and root excluded
 *   items — root + attachment-bearing early messages + the messages behind text
 */
export async function historyBlock(ctx, rest, msg, currentMessageId) {
  const want = num(ctx.config.historyMessages, 0);
  const threadId = str(msg.thread_id);
  const chatId = str(msg.chat_id);
  if (want <= 0 || (!threadId && !chatId)) return { root: "", text: "", items: [] };

  const head = threadId
    ? await rest.listMessages(threadId, Math.min(want * 3, 30), { type: "thread", sort: "ByCreateTimeAsc" }).catch(() => [])
    : [];
  const tail = threadId
    ? await rest.listMessages(threadId, Math.min(want + 1, 50), { type: "thread", sort: "ByCreateTimeDesc" })
    : await rest.listMessages(chatId, Math.min(want + 1, 50));

  const rootId = str(msg.root_id) || str(head[0]?.message_id);
  const rootItem = threadId
    ? (head.find((it) => str(it?.message_id) === rootId)
      ?? (rootId && rootId !== currentMessageId ? await rest.getMessage(rootId).catch(() => null) : null))
    : null;

  const usable = (it) => it
    && str(it.message_id)
    && str(it.message_id) !== currentMessageId
    && !str(it.deleted);

  // Newest-first, deduped, root excluded from the text list.
  const seen = new Set();
  const ordered = [];
  for (const it of tail) {
    if (!usable(it) || str(it.message_id) === rootId || seen.has(str(it.message_id))) continue;
    seen.add(str(it.message_id));
    ordered.push(it);
  }

  const textItems = [];
  const lines = [];
  for (const it of ordered) {
    const body = textOf({ message: { message_type: it.msg_type, content: it.body?.content, mentions: [] } });
    const files = attachmentKeysOf(it);
    if (!body && files.length === 0) continue;
    textItems.push(it);
    lines.push(`- ${lineFor(it, body, files)}`);
    if (textItems.length >= want) break;
  }

  // Early messages are kept for their files even when their text falls outside
  // the window — that is where screenshots live.
  const earlyFiles = [];
  for (const it of head) {
    if (!usable(it) || str(it.message_id) === rootId) continue;
    const refs = attachmentKeysOf(it);
    if (refs.length === 0) continue;
    if (seen.has(str(it.message_id))) continue;
    earlyFiles.push(it);
  }

  const root = rootItem && str(rootItem.message_id) !== currentMessageId
    ? lineFor(rootItem, textOf({ message: { message_type: rootItem.msg_type, content: rootItem.body?.content, mentions: [] } }), attachmentKeysOf(rootItem))
    : "";

  return {
    root,
    text: lines.slice().reverse().join("\n"),
    items: [...(rootItem ? [rootItem] : []), ...earlyFiles, ...textItems.slice().reverse()],
  };
}

/** One context line: "[13:22] who: text-or-[image ×2]". */
function lineFor(item, body, files) {
  const who = first(item?.sender_name, item?.sender?.id, item?.sender?.sender_id?.open_id) || "?";
  const ts = Number(item?.create_time ?? 0);
  // Local HH:MM — the agent reads these as "when did this happen".
  const clock = ts > 0 ? new Date(ts).toTimeString().slice(0, 5) : "-";
  const label = body ? body.slice(0, 300).replace(/\n/g, " ") : `[${str(item?.msg_type) || "附件"} ×${files.length}]`;
  return `[${clock}] ${who.slice(0, 20)}: ${label}`;
}

// ── streaming (live card) ────────────────────────────────────────────────────

export async function onProgress(ctx, row, text, seq) {
  if (ctx.config.stream === false) return;
  if (finishedRows.has(row.id)) return;
  const rest = restFor(ctx);
  if (!rest) return;

  const key = `card:${row.id}`;
  const state = ctx.kv.get(key) ?? null;
  const title = `⏳ ${str(row.title) || row.thread}`;

  try {
    if (!state?.messageId) {
      const target = receiveTargetOf(row.thread);
      const parent = str(ctx.kv.get(`conv:${row.thread}`));
      const res = await rest.createCard(target, cardJson(title, text), parent);
      const messageId = str(res?.data?.message_id);
      if (messageId) {
        ctx.kv.set(key, { messageId, seq, at: Date.now() });
        ctx.log(`stream card ${messageId} opened`);
      } else {
        ctx.warn("stream card: no message_id in the create response");
      }
      return;
    }
    // The core already throttles; this only guards against bursts.
    if (Date.now() - num(state.at, 0) < 700) return;
    await rest.patchCard(state.messageId, cardJson(title, text));
    ctx.kv.set(key, { messageId: state.messageId, seq, at: Date.now() });
  } catch (e) {
    ctx.warn(`stream card failed: ${describe(e)}`);
  }
}

// ── outbound ─────────────────────────────────────────────────────────────────

export async function send(ctx, row, text) {
  finishedRows.add(row.id);
  if (finishedRows.size > 500) {
    for (const id of [...finishedRows].slice(0, 250)) finishedRows.delete(id);
  }
  const rest = restFor(ctx);
  if (!rest) return ctx.warn("send skipped: no appId/appSecret");

  const body = String(text ?? "");
  const chunks = splitForSend(body, ctx.config.chunkChars);
  const target = receiveTargetOf(row.thread);

  // If a live card was opened for this turn, finish in place instead of
  // stacking a second message on top of it.
  const cardKey = `card:${row.id}`;
  const card = ctx.kv.get(cardKey);
  if (card?.messageId && ctx.config.stream !== false) {
    try {
      await rest.patchCard(
        card.messageId,
        cardJson(`✅ ${str(row.title) || row.thread}`, chunks[0] ?? "(无输出)"),
      );
      ctx.kv.del(cardKey);
      for (const extra of chunks.slice(1)) await rest.sendChunk(target, ctx, row, extra);
      ctx.log(`finished card ${card.messageId} (${chunks.length} chunk(s))`);
      return;
    } catch (e) {
      ctx.warn(`card finish failed (${describe(e)}), falling back to text`);
      ctx.kv.del(cardKey);
    }
  }

  for (const chunk of chunks) await rest.sendChunk(target, ctx, row, chunk);
  ctx.log(`sent ${chunks.length} chunk(s) to ${row.thread}`);
}

// ── REST (ours, no SDK) ──────────────────────────────────────────────────────

function makeRest({ origin, appId, appSecret }) {
  let token = "";
  let tokenExpiresAt = 0;

  async function accessToken() {
    if (token && Date.now() < tokenExpiresAt) return token;
    const j = await postJson(`${origin}/open-apis/auth/v3/tenant_access_token/internal`, {
      app_id: appId,
      app_secret: appSecret,
    });
    token = j.tenant_access_token;
    const lifetime = num(j.expire, 7200);
    tokenExpiresAt = Date.now() + Math.max(60, lifetime - 300) * 1000;
    return token;
  }

  async function authed(url, init = {}) {
    const t = await accessToken();
    const r = await fetch(url.startsWith("http") ? url : `${origin}${url}`, {
      ...init,
      headers: { ...(init.headers ?? {}), authorization: `Bearer ${t}` },
      signal: init.signal ?? AbortSignal.timeout(20_000),
    });
    return r;
  }

  return {
    async botInfo() {
      const r = await authed("/open-apis/bot/v3/info/");
      const j = await r.json().catch(() => ({}));
      if (j.code !== 0) throw Object.assign(new Error(`${j.code}: ${j.msg ?? r.status}`), { response: { data: j } });
      return j;
    },

    async create(receiveIdType, receiveId, msgType, content) {
      const t = await accessToken();
      return postJson(
        `${origin}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`,
        { receive_id: receiveId, msg_type: msgType, content },
        t,
      );
    },

    async reply(messageId, msgType, content) {
      const t = await accessToken();
      return postJson(
        `${origin}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
        { msg_type: msgType, content },
        t,
      );
    },

    /** Text, threaded onto the question when we know its message id. */
    async sendChunk(target, ctx, row, text) {
      const content = JSON.stringify({ text });
      const parent = row?.id ? str(ctx.kv.get(`conv:${row.thread}`)) : "";
      if (parent) {
        try {
          return await this.reply(parent, "text", content);
        } catch (e) {
          ctx.warn(`reply failed (${describe(e)}), sending fresh`);
        }
      }
      return this.create(target.receiveIdType, target.receiveId, "text", content);
    },

    async createCard(target, card, parentMessageId = "") {
      const content = JSON.stringify(card);
      if (parentMessageId) return this.reply(parentMessageId, "interactive", content);
      return this.create(target.receiveIdType, target.receiveId, "interactive", content);
    },

    async patchCard(messageId, card) {
      const t = await accessToken();
      const r = await fetch(`${origin}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${t}` },
        body: JSON.stringify({ content: JSON.stringify(card) }),
        signal: AbortSignal.timeout(20_000),
      });
      const j = await r.json().catch(() => ({}));
      if (j.code !== 0) throw Object.assign(new Error(`${j.code}: ${j.msg ?? r.status}`), { response: { data: j } });
      return j;
    },

    async downloadResource(messageId, fileKey, type, maxBytes) {
      const r = await authed(
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${encodeURIComponent(type)}`,
        { signal: AbortSignal.timeout(60_000) },
      );
      if (!r.ok) throw new Error(`resource download ${r.status}`);
      const declared = Number(r.headers.get("content-length") ?? 0);
      if (declared > maxBytes) throw new Error(`resource too large (${declared} > ${maxBytes})`);
      const buffer = Buffer.from(await r.arrayBuffer());
      if (buffer.length > maxBytes) throw new Error(`resource too large (${buffer.length} > ${maxBytes})`);
      return { buffer, contentType: str(r.headers.get("content-type")) };
    },

    /** Chat metadata — used only to name the conversation pane nicely. */
    async chatInfo(chatId) {
      const r = await authed(`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
      const j = await r.json().catch(() => ({}));
      if (j.code !== 0) throw Object.assign(new Error(`${j.code}: ${j.msg ?? r.status}`), { response: { data: j } });
      return j;
    },

    /** One message by id — used to fetch a thread's root when it is out of window. */
    async getMessage(messageId) {
      const r = await authed(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`);
      const j = await r.json().catch(() => ({}));
      if (j.code !== 0) throw Object.assign(new Error(`${j.code}: ${j.msg ?? r.status}`), { response: { data: j } });
      return j?.data?.items?.[0] ?? null;
    },

    /**
     * List messages from a container. A topic group's context is the THREAD, not
     * the chat — pulling chat-scoped history there returns other conversations.
     */
    async listMessages(containerId, pageSize, { type = "chat", sort = "ByCreateTimeDesc" } = {}) {
      const q = new URLSearchParams({
        container_id_type: type,
        container_id: containerId,
        sort_type: sort,
        page_size: String(pageSize),
        with_sender_name: "true",
      });
      const r = await authed(`/open-apis/im/v1/messages?${q}`);
      const j = await r.json().catch(() => ({}));
      if (j.code !== 0) throw Object.assign(new Error(`${j.code}: ${j.msg ?? r.status}`), { response: { data: j } });
      return j?.data?.items ?? [];
    },
  };
}

async function postJson(url, body, token) {
  const r = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const j = await r.json().catch(() => ({}));
  if (j.code !== 0) throw Object.assign(new Error(`${j.code}: ${j.msg ?? r.status}`), { response: { data: j } });
  return j;
}