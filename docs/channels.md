# hdshipd channel adapters

Drop a `<name>.mjs` here and it is loaded live — a 300ms fs.watch debounce, no
restart. Files here shadow adapters of the same `meta.name` in
`~/.local/lib/hdshipd/channels/` (built-in: `telegram`, `process`, `feishu`).

**Note on `config.json`:** adapter *files* reload live, but `config.json` is read
at boot. After editing config, `systemctl --user restart hdshipd`.

## Optional dependencies

Core and most adapters have none. `feishu` inbound needs the official SDK for the
long-connection protobuf framing; it lives beside the core, not in it, and the
adapter degrades to a warning when it is absent:

```sh
cd ~/.local/lib/hdshipd && npm i @larksuiteoapi/node-sdk
```

Node resolves `@larksuiteoapi/node-sdk` upward from `channels/`, so adapters in
`~/.local/lib/hdshipd/channels/` see it. Adapters in this user directory do **not**
(they sit outside that tree) — vendor them yourself if you need it here.

## Contract

```js
export const meta = { name: "matrix", description: "...", mode: "pull" };

// INBOUND (optional). Long-running loops are fine — never awaited.
export async function start(ctx) {
  ctx.ingest({
    thread: "<conversation id>",   // replies are routed back by this
    body: "<message text>",
    title: "<optional label>",
    target: "<pane id>",           // optional; else routes/defaultTarget decides
    idempotency_key: "<unique>",   // optional; dedupes redelivery
  });
}

// STREAMING (optional). Called while the agent turn is still running, with
// only the pane lines that appeared after the turn started.
export async function onProgress(ctx, row, text, seq) {}

// OUTBOUND (optional). Called with the finished result for this source.
export async function send(ctx, row, text) {
  // row: { id, source, thread, target, title }
}
```

## ctx

| field | meaning |
|---|---|
| `ctx.id` | adapter name (`meta.name`) |
| `ctx.config` | `config.json → channels.<id>`, and `ctx.config.enabled === false` skips start |
| `ctx.state` | private dir, already created: `~/.local/state/hdshipd/channels/<id>` |
| `ctx.kv` | durable per-adapter store: `get(key, fallback)` / `set(key, value)` / `del(key)`. SQLite-backed, JSON values, survives restarts. Use it for conversation pointers and card ids instead of writing JSON files. |
| `ctx.files` | `save({messageId, kind, name, mime, sourceKey, buffer})` → `{id, path, size}`. Writes under `~/.local/state/hdshipd/files/<messageId>/`, refuses path traversal, de-duplicates names, and records a row in `attachments`. |
| `ctx.signal` | AbortSignal, fires on daemon shutdown — stop loops on it |
| `ctx.log` / `ctx.warn` | prefixed logging |
| `ctx.ingest(payload)` | same envelope as `POST /ingress`; `source` defaults to this id |

## Streaming, precisely

`onProgress` is only called for adapters that define it. The core samples
`herdr pane read --source recent-unwrapped` every `progressIntervalMs` (1.5s),
takes the first sample as a **baseline**, and forwards only lines that appear
afterwards. That is why a full-screen agent's frame, status bar and token
counter never reach the card: they were already on screen when the turn began.
`text` is cumulative, capped at `progressMaxChars`.

```sh
hdshipd progress-preview <pane>   # what an adapter would receive right now
hdshipd progress-watch <pane>     # run the real loop against a live pane
```

## Rules that keep it sane

- Adapters reload on their own: save the file, watch `journalctl --user -u hdshipd -f`.
  Edits are debounced 300ms, and a file that fails to parse keeps the previously
  running copy. `hdshipd reload` forces a rescan.
- An adapter with no `send` still works: replies are just logged.
- One `ingest` call = one queued message. Do not batch unrelated conversations.
- Keep secrets in `config.json` (`ctx.config`), never in the adapter file.
- Adapters may expose pure helpers as named exports (see `feishu.mjs`:
  `conversationKey`, `textOf`, `splitForSend`) so they can be tested offline.

## 整群关掉（`enabled: false`）

`mentionOnly` 说的是「要不要 @ 才响应」，但有时你想的是「这个群我根本不听」。那用 `enabled`：

```json
"chatPolicies": {
  "oc_8f3a7ee282464f6691db1c65c8efcf74": { "enabled": false }
}
```

效果：该群的任何消息都在**下载附件、查历史、进队列之前**就被丢弃，只在这个进程里第一次遇到时记一行

```
chat oc_8f3a… is disabled in chatPolicies — ignoring it from now on
```

启动日志也会列出来：`chat policies: … | not listening: efcf74`。

机器人仍在群里（飞书那边照常显示在线），只是我们不理它。想恢复就删掉那条配置并重启。

## 话题群：上下文是线程，不是群

话题群（topic group）里每条消息都属于一个 thread。拉历史时必须用
`container_id_type=thread&container_id=<thread_id>` —— 用 `chat` 会拉回**同群其它话题**的消息，
对 agent 来说是「给错的上下文」，比没有更糟。

feishu 适配器的行为：

- 有 `thread_id` → 线程作用域、按时间正序，根消息标 `(线程开头)`
- 没有 → 群作用域、按时间倒序（普通群没有话题）
- 窗口**覆盖线程两头**：开头（根消息 + 紧跟的截图）+ 最新 `historyMessages` 条（当前问题）。
  只取最新会丢掉截图（截图总在开头），只取开头会丢掉问题。
- 根消息单独一块 `--- 话题 ---` 放在最前，并且从历史列表里去重，不会出现两次。
- 线程窗口里的**附件都会下载**（默认最多 6 个）：截图常常是不带 @ 直接发的，
  那些消息不会作为事件到达，但会出现在线程开头。

```json
"historyMessages": 6,        // 带几条上下文
"historyAttachments": true   // 要不要把线程里的附件也拉下来
```

时间戳用本地时间（`13:22` 而不是 UTC 的 `05:22`）—— agent 读它判断"什么时候发生的"。
