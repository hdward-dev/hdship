---
name: hdship
description: "Hand a task to another herdr agent and collect the result back as a file. Use when work must run inside another agent's chat or session, when a peer agent should do something and report back, or when you must inspect another agent's terminal state or answer its permission prompt. Requires herdr (HERDR_PANE_ID set). Skip it when you can do the work yourself in this session."
allowed-tools:
  - Bash
  - Read
---

# hdship

Two agents, one request. `hdship` is a CLI on `PATH` (`~/.local/bin/hdship`). It carries
the **task** through herdr and the **result** through a file.

A request lives in `~/.local/state/hdship/req/<REQ>/` and holds
`task.md`, `meta.json`, `result.md`, `DONE`, and `blocked.txt` when there is one.

## 什么时候该用（而不是自己干）

先问一句：**这件事我自己做，是不是要跨出这个 pane？** 如果是，再考虑接力。

| 情况 | 为什么接给另一个 agent |
|---|---|
| 另一个仓库 / 另一块机器的活 | 对方 pane 已经在那个 cwd 里，有那个仓库的上下文和工具链 |
| 异构 agent 更擅长 | 比如 claude 跑长文写作、agy 跑某套本地工具链，你这边没有 |
| 长任务（构建、回归、批量采集） | 派出去后你可以结束这一轮，不用干等；回调会把你叫醒 |
| 会话快满了 | 把一块独立工作交给新 pane，自己的上下文留给结论 |
| 需要人接手的审批链 | 对方卡在权限对话框时，你能读对话框、把选择权交回给人 |
| 先取证再下结论 | 派对方去查证，你拿到 `result.md` 再写判断，而不是转述二手信息 |

**不该用的情况**：紧凑的「改一行 → 跑一次 → 看输出」循环。回调要等对方完成整轮，
秒到分钟级；那种循环应当直接驱动终端：`herdr pane run <pane> "cmd"` 然后
`herdr pane read <pane> --source recent-unwrapped`。

## A — sending

```sh
hdship send <target_pane> --task-file task.md --title "short label" --deadline 30m
```

`<target_pane>` is a herdr pane id (`w2:t9`) or an agent name. It prints the REQ id and
prompts B at once without blocking.

Then **end your turn**. Ending the turn is what parks you at `idle` so that B's callback
arrives as a new message. Do not sit in a `collect --wait` loop, and do not poll
`status` in a tight loop.

The wake-up message is short: `REQ-… done — <path>`.

```sh
hdship collect           # print result.md for every finished request, then mark it read
hdship collect --json    # same, machine-readable
hdship status            # live table: REQ / target / state / age / deadline
```

**Read `result.md`, not the chat window.** The message is a pointer; the file is the
deliverable. Trust the file over any summary in the text.

## B — answering

A task you receive carries a `REQ:` line that already spells out what to do. The short
version:

```sh
# write the result first: root cause, diff, test output, what is still open
hdship done <REQ>                       # files it and pokes A back
hdship done <REQ> --result-file out.md  # from a file you already wrote
```

If you cannot run `hdship`, write `result.md` into that request directory and create an
empty `DONE` file beside it. Never paste the result into chat instead.

Do not run `hdship send` to answer a request — that creates a new request and a loop.
Answer with `done`.

## A — when the result is not enough

```sh
hdship inspect <target>               # agent status + foreground processes + unwrapped output
hdship inspect <target> --tail 200
hdship blocked <target>               # read-only dump of an approval dialog
```

Prefer `inspect` over prompting B again: it costs no tokens on B's side.

## Permission prompts belong to the human

`herdr agent prompt` refuses a blocked agent with `agent_blocked`. Do not route around
that by guessing keys.

- `hdship blocked <target>` prints the dialog text and saves it to `blocked.txt`.
- When you cannot decide, stop and show the user the dialog.
- `hdship answer <target> <key> --confirm` exists, but run it only after the user has
  told you exactly which option to pick. It writes to `audit.log` and re-checks status.
- `hdship blocked <target> --notify` also raises a desktop notification for that dialog.

### Get the human's attention

A blocked agent sits there until someone answers it, and nobody notices while the
terminal is in the background. That alerting no longer lives in this CLI: it is the
herdr plugin `me.hdship.notify`, which fires on herdr's own
`pane.agent_status_changed` event instead of polling.

```sh
herdr plugin list                              # confirm me.hdship.notify is enabled
herdr plugin action invoke me.hdship.notify.toggle   # mute / unmute without uninstalling
```

It alerts on `blocked` (critical) and `done`. Because it is event-driven it lands in
well under a second, and it costs nothing while idle. If you inherit a machine without
it: `herdr plugin link ~/.herdr-plugins/hdship-notify`.

The CLI still raises a one-off notification on demand: `hdship blocked <target> --notify`
and `hdship done --desktop-notify`.

Do not try `hdship notifyd` — it was removed on purpose, and now prints a pointer to
the plugin.

## Gateway: messages from outside

`hdship` moves a task between two agents. `hdshipd` is the other direction: it takes
messages from external software (Feishu, Telegram, HTTP webhook, or any script that
prints JSON lines) and turns them into agent turns.

```sh
hdshipd doctor            # env, panes, loaded channel adapters, queue counts
hdshipd channels          # which adapters loaded, and which hooks they expose
systemctl --user status hdshipd
```

- HTTP entry: `POST http://127.0.0.1:9292/ingress` with
  `{source, thread, body, target?, idempotency_key?}`; needs
  `authorization: Bearer $(cat ~/.local/state/hdshipd/token)`.
  `idempotency_key` makes redelivery harmless — pass the platform's message id.
- A channel is a file: drop `<name>.mjs` into `~/.config/hdshipd/channels/` (see the
  README there). Adapters hot reload — no restart. `config.json` does **not**: after
  editing it, `systemctl --user restart hdshipd`. Same for `hdshipd` itself.
- Replies route back through the adapter that owns the message's `source`.
- Use `hdshipd` for inbound work, and `hdship` when *you* are the one delegating.

### Where the work lands: message-boxes

Incoming conversations do not hijack whatever pane you were using. They live in a
single herdr workspace labelled **`message-boxes`**, one pane per conversation.

```sh
hdshipd box list          # tabs, panes, per-conversation map, remaining capacity
hdshipd box close <label> # close one conversation's pane
hdshipd box gc            # reclaim panes idle past perConversation.idleMinutes
hdshipd box ensure <ch> --per-thread --write   # wire a channel to per-thread routing
```

Naming has two halves, because herdr constrains agent names but tabs are free text:

| thing | example | constraint |
|---|---|---|
| agent name | `feishu-oc-aaa-d340` | `[a-z0-9_-]`, starts with a letter, ≤32 |
| tab label | `测试群A · d340` | anything; keeps the human name |

The trailing 4 hex is a hash of the conversation key, so two chats with the same
display name still get their own pane.

Routing target in `config.json → routes[].target` may be:

| spec | meaning |
|---|---|
| `w2:pC` | that exact pane while it lives; falls back to the channel pane if it is gone |
| `channel:feishu` | one pane for the whole channel |
| `thread` | **one pane per conversation**, created on first message |

Nothing needs to exist beforehand. If the workspace, tab, or agent is missing (first
ever message, herdr restart, you closed it), the gateway creates it, and restarts a
dead agent inside an existing pane. Capacity is three independent ceilings in
`config.json → perConversation`: `maxPerChannel` (12), `maxTotal` (24), `minFreeMb`
(4096). An agent pane costs roughly 220 MB RSS, so the memory floor is the one that
protects the machine. When a ceiling is hit the message is marked `failed` with a
message naming the command that fixes it — it is never dropped silently.

### Answering: what the gateway expects back

Each turn's prompt asks for two steps: write the result to
`~/.local/state/hdshipd/results/<id>.md`, then POST it to `/result/<id>`. That is the
fast path, not the only one — do not assume an agent complied:

1. result file, if it appeared;
2. otherwise the newest `assistant` message from the pane's `agent_session` jsonl
   (every herdr integration reports that path, so this needs no cooperation);
3. otherwise the pane's visible tail, and only if it reads like prose.

A result file that is empty template boilerplate (`根因：N/A / 改动：无`) is treated as
missing. So an answer typed only into the terminal still reaches the sender.

### When an agent blocks

A blocked agent is invisible from the outside. After `blockedTimeout.afterMinutes`
(default 5) the gateway messages the sender with the pane, the dialog tail, and the
commands to resolve it. Notified once per blocking episode; `repeatMinutes: 0`. Check
or fire it by hand:

```sh
hdshipd blocked-notify
hdship blocked <pane>            # read the dialog
hdship answer <pane> <key> --confirm   # only after the human decides
```

After a human resolves it, `POST /messages/<id>/retry` re-runs that message.

### Debugging a prompt or a pane

```sh
hdshipd preview-prompt <thread> [body]   # exactly what the agent will receive
hdshipd progress-preview <pane>          # what a streaming adapter would see
hdshipd progress-watch <pane> --seconds 15
```

The bearer token is deliberately **not** in the prompt: it is written to
`~/.local/state/hdshipd/token` (0600) and referenced as `$(cat …)`, so it stays out of
terminal scrollback and the agent's session jsonl.

## Honest limits

- A callback takes seconds to minutes, because B must finish its turn. Never use hdship
  for a tight edit-run loop; drive B's terminal directly instead:
  `herdr pane run <target> "cmd"` then `herdr pane read <target> --source recent-unwrapped`.
- `blocked` is only detected for agents that herdr integrates with — check
  `herdr integration status`. Otherwise the state reads `unknown` and callbacks are
  unreliable.
- If B dies or runs out of quota it stays `waiting` and no callback ever comes.
  `hdship status` flags overdue requests; check it instead of waiting forever.
- One request per piece of work. Do not batch three questions into one REQ.
- Desktop notifications need `notify-send` or `dbus-send`. They are off by default for
  one-shot commands: set `HDSHIP_NOTIFY=1`, or pass `--desktop-notify` to `done` /
  `--notify` to `blocked`. Unattended blocked/done alerts come from the herdr plugin
  `me.hdship.notify`, not from this CLI.
- `hdship gc --older-than 7d` trims old requests from the state directory.
### Feishu: which messages count

Two different questions, two different answers.

| situation | processed? | why |
|---|---|---|
| DM to the bot | **yes, always** | `chat_type: p2p`; `mentionOnly` only governs groups |
| group message @-mentioning the **bot** | yes | bot open_id is always a trigger |
| group message @-mentioning **you** | yes | `mentionOpenIds` defaults to `allowedOpenIds` |
| group message @-mentioning a third party | no | logged as `ignored group message … mentions=[a:1b2c3d]` |
| group message with no mention | no | same log line; set `mentionOnly: false` to take all |

```json
"feishu": {
  "mentionOnly": true,
  "allowedOpenIds": ["ou_…"],   // who may drive the bot at all
  "mentionOpenIds": []          // who counts as "@-me"; empty = allowedOpenIds
}
```

**Platform prerequisite that no code can work around:** a Feishu bot in a group only
receives messages that @-mention *the bot* unless the app holds
`im:message.group_msg` (获取群组中所有消息, a sensitive scope needing approval). Without
it, a colleague @-mentioning a human never reaches the gateway — nothing is logged
because the event never arrives. If group traffic looks silent, check that scope first,
then `hdshipd doctor` and the `ignored group message` lines.

### When a pane goes silent

A pane can report `working` and still be dead: we hit a model route that returned
zero bytes for 15 minutes while the spinner kept turning. The transcript file is
the only honest signal, so the gateway watches it.

- While a message waits on a busy pane, that pane is watched. If its
  `agent_session` jsonl stops growing for `stuckPane.escAfterMinutes` (20), the
  gateway sends Escape; if it is still silent at `killAfterMinutes` (25), it
  SIGTERMs the agent — the conversation pane then rebuilds itself on the next
  dispatch, and the waiting row retries.
- It refuses to kill when the foreground process name does not match the agent
  kind, so it cannot take out a shell or an unrelated process.
- Check by hand, read-only:

```sh
hdshipd stuck-check     # per working pane: session growth, watched?, kill target
```

Failure handling is now split three ways, which matters for diagnosis:

| herdr says | what happened | gateway does |
|---|---|---|
| `agent_prompt_stalled` | prompt never accepted within 5s, nothing is running | re-prompt (up to 5 tries) |
| `timeout` | the turn really ran past `promptTimeoutMs` | Escape once, then harvest; never re-prompt into a busy pane |
| `agent_not_running` | pane lost its agent (killed, crashed) | requeue; the next dispatch restarts the agent |

Harvesting also refuses stale material: an assistant record older than
`prompted_at` is the *previous* turn's answer and is rejected, and text that is
only timers/status lines (`Elapsed 17m 0s`) never reaches the sender.

## 后端：hc 还是 herdr

目标名字的形态取决于运行时，你不需要记：

- `hc`（herdr-core，**桌面版默认**）：目标是 terminal 地址（`t7`）或它的名字（`b-side`）
- `herdr`（经典服务）：目标是 pane id（`w9:pF`）或 agent 名

`hdship` 自己判断当前用哪个，你只管传目标。想知道是哪个：

```sh
hdship-backend backend          # {"ok":true,"backend":"hc"}
HDSHIP_BACKEND=herdr hdship status   # 临时切到另一个
```

一处差异值得记住：`hc` 上 `hdship inspect` 不会显示 session 路径（它不暴露 transcript），
所以「结果不是不够、而是你看不懂」时，只能靠 `inspect` 里的输出尾部判断；
`herdr` 上则会直接给出会话 jsonl 的位置。

一个小细节：网关在 hc 上建的目标会带一个 `where="message-boxes / <会话名>"` 的 label，
那是桌面版界面分组的依据。你手动 `hc run` 起的终端如果不带 `where`，在界面上会散着不在那个空间里。

## 跨运行时：请求会记住自己属于哪个后端

`hdship send` 会把**当时生效的后端**（`hc` 或 `herdr`）写进 `meta.json` 的 `backend`，
`hdship status` 里那列 `WHERE` 就是它。这样做的原因很实际：A 和 B 可能不在同一个运行时里 ——
A 在 herdr 的 pane，B 在 hc 的 terminal。

`hdship done` 会用**记录里的后端**去回调 A，而不是你当前 shell 的后端：

```
$ HDSHIP_BACKEND=herdr hdship done REQ-…
  (A lives on 'hc', this shell is on 'herdr' — notifying through 'hc')
  filed REQ-… and notified a-side
```

所以跨运行时接力是安全的：结果文件照常落地，唤醒 A 也不会走错地方。
如果你在 herdr 的 pane 里发一条给 hc 的任务，A 不会被误记成 herdr 的 pane id ——
`HERDR_PANE_ID` 只在后端是 `herdr` 时才会被当作 A 的地址。

## 不要动不是自己建的目标

`hc` 的 terminal 命名空间是**共用的** —— 桌面版自己开的终端、你手动起的、网关为会话建的，全在同一个
`hc ls` 里。凭「看着像我的」去 `kill` 会误伤，这条规矩是拿一次真事故换来的：

> 排查时看到一个陌生地址的 terminal，假定是自己刚才测试的残留，先 `kill` 了再去看它的
> `where` —— 那是用户一分钟前在桌面版里新开的窗口。

判断归属，**只看这两个字段，且在动手之前看**：

```sh
hc ls --json | node -e '...'   # 每条有 where 和 labels
```

- `where` 以 `message-boxes /` 开头 → 网关为会话建的，可以关（用 `hdshipd box close`）
- `labels` 里有 `herdr.space` / `herdr.tab` → 桌面版的终端，**永远不要碰**
- 都不是 → 不认识的东西，不要碰

`hdshipd box close` 现在会自己拦：目标不是我们建的会直接拒绝（退出码 1），除非显式 `--force`。
`hdshipd box gc` 只回收 `conversations` 表里记录的目标，不会碰其它。

## 自己是谁：A 的地址从哪来

`hdship send` 要记录「A 在哪」，对端完成时才回得来。地址按运行时取自环境变量：

| 运行时 | A 的地址来自 |
|---|---|
| hc | `HC_TERMINAL_ID`（hc 会注入，例如 `t1g`） |
| herdr | `HERDR_PANE_ID`（例如 `w9:pF`） |

注意 hc 终端里**也会看到 `HERDR_PANE_ID`** —— 那是从启动 hc 的进程继承来的脏值，指向一个跟这个
终端无关的 herdr pane。所以只能按运行时选，不能"哪个变量有值就用哪个"。

环境变量拿不到时（包装脚本、daemon 里）显式指定：

```sh
hdship send b-side --task "..." --from my-terminal-name
HDSHIP_SELF=my-terminal-name hdship send ...
```

两个都没有的话 `send` 会警告：对端无法唤醒你，只能 `hdship collect` 拉结果。
