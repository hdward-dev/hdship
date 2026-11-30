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
