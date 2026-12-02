# hdship

把 [herdr](https://herdr.dev) 里的 AI agent 彼此连起来，再接上外面的世界：**agent 之间能互相派活，外部消息也能进来。**

## 简介

hdship 不是又一个 agent 框架。它给**已经在 herdr 里跑着的 agent** 补上两个方向的通信缺口：

| | 功能 | 通信方向 | 一句话 |
|---|---|---|---|
| **①** | **agent 之间的消息交互** | agent ↔ agent | A 把任务交给 B，B 把结果写进文件并回调，A 醒来读文件 |
| **②** | **外部消息渠道** | 人 → agent → 人 | 飞书 / Telegram / webhook 的消息进入 agent，回答送回原会话 |

两者共用同一套底子（herdr 的 pane、一个 SQLite 队列、「结果落文件」的约定），但解决的是两种完全不同的失败模式：

- **①** 缺的是**交付通道**。两个 agent 之间没有交货的地方，只能靠人在中间转述，或者把大段结论糊进聊天窗口。
- **②** 缺的是**入口**。herdr 是终端里的工作台：每个 agent 活在自己的 pane，能在任意目录跑命令、改代码 —— 但你一离开电脑就指挥不动它。

### ① agent 之间的消息交互

```
A（pane 1）── hdship send <target> ──►  B（pane 2）
    ▲                                        │
    └──── 回调 + result.md（走文件）◄───────┘
```

- **任务走 herdr，结果走文件**：不把结论贴进聊天窗口（会被截断、会被后续消息冲掉、无法 diff）
- **A 结束这一轮才算交出去**：这是 A 能被回调叫醒的前提，而不是阻塞干等
- **能跨的东西**：跨 pane、跨仓库（对方 cwd 就在那里）、跨 agent 类型（pi / claude / agy…）
- **验收时有手段**：`status` 看板、`watch` 阻塞等、`inspect` 看对方现场、`blocked`/`answer` 处理权限对话框
- **人始终在环路里**：`answer` 不加 `--confirm` 会直接拒绝执行

### ② 外部消息渠道

```
飞书（长连接） / Telegram / 任意 HTTP webhook
        │
        ▼
   hdshipd   SQLite 队列 · 幂等键 · 路由 · 重试 · 看门狗
        │  herdr agent prompt
        ▼
   agent pane   ──►   回答 / 流式卡片   ──►   回到原会话
```

- **入站**：消息 → 队列（幂等键去重）→ `herdr agent prompt` → agent 干活
- **出站**：回答回到原来那个窗口；飞书会边跑边刷流式卡片，长文自动分片
- **隔离**：一个会话一个目标（herdr 下是 pane，hc 下是 terminal），互不干扰；渠道目标全在 `message-boxes` 里
- **不靠公网**：飞书走 WebSocket 长连接，不需要公网 IP、不用 webhook、不用内网穿透
- **渠道可插拔**：一个 `.mjs` 文件就是一个渠道，热加载；不想写 JS 就用 `process` 适配器（任何能打印 JSON 行的脚本）

选哪一个：agent 之间交货用 ①，外部来的人问用 ②。两者可以串（②的会话 pane 里发现该找另一个仓库的 agent，就发起 ①）。

## 三个组件

| 组件 | 语言 | 行数 | 对应功能 | 职责 |
|---|---|---|---|---|
| `bin/hdship` | bash | ~640 | ① | agent↔agent 接力 CLI：`send` / `done` / `collect` / `blocked` / `answer` |
| `bin/hdshipd` | node（零依赖） | ~2300 | ② | 网关守护进程：队列、路由、派发、收获、看门狗 |
| `bin/hdship-backend` | node（零依赖） | ~430 | ①② | 运行时接缝：一个接口，同时认识 `hc`（桌面版）和 `herdr` |
| `herdr-plugin/` | node | ~160 | ①② | herdr 插件：**所有** pane 的 blocked/done 桌面通知 + 手动开关 |

渠道适配器（`channels/*.mjs`）是 ② 的外挂部分：`feishu`、`telegram`、`process`。

## 快速开始

```bash
git clone git@github.com:hdward-dev/hdship.git
cd hdship
./install.sh --dry-run     # 先看它要动哪些文件
./install.sh
```

装完会得到：

```
~/.local/bin/hdship                                      CLI
~/.local/bin/hdshipd                                     网关
~/.local/bin/hdship-backend                              运行时接缝（hc / herdr）
~/.local/lib/hdshipd/channels/{feishu,telegram,process}.mjs   内置适配器
~/.herdr-plugins/hdship-notify/                          通知插件
~/.agents/skills/hdship/SKILL.md                         agent 用的说明书
~/.config/hdshipd/config.json                            配置（0600）
```

```bash
# 1. 填配置：最低限度要有 routes 和目标 pane
$EDITOR ~/.config/hdshipd/config.json

# 2. 常驻
hdshipd install-service
systemctl --user daemon-reload && systemctl --user enable --now hdshipd

# 3. 自检
hdshipd doctor          # 环境、后端、适配器、队列
hdshipd channels        # 每个适配器暴露了哪些钩子、生效配置（密钥脱敏）
hdshipd box list        # 会话目标 + 剩余容量
hdship-backend backend  # 当前驱动 hc 还是 herdr
```

发一条试试（先试 agent 接力，再试外部入口）：

```bash
# ① agent → agent：把活交给隔壁 pane 的 agent，结果会落成文件
hdship send w9:pF --task "看一下 x 分支为什么构建失败" --deadline 30m
hdship status            # 看板
hdship collect           # 对方 done 之后，取回 result.md

# ② 外部 → agent：任何能发 HTTP 的东西都算一个渠道
curl -s localhost:9292/ingress \
  -H "authorization: Bearer $(cat ~/.local/state/hdshipd/token)" \
  -H 'content-type: application/json' \
  -d '{"source":"webhook","thread":"deploy","body":"为什么最新构建挂了？","target":"w2:pC"}'
```

## agent ↔ agent：任务接力

上面 ① 是概览，这里是细节：一个请求的生命周期、六种典型场景、配套命令、以及三个诚实
的限制。

```
A: hdship send w9:pF --task-file task.md --deadline 30m
A: （结束这一轮 —— 这一步才是让 A 能被叫醒的关键）
B: 干活，把结果写进 result.md，然后 hdship done <REQ>
A: 被唤醒：“REQ-… done — /path/to/result.md”
A: 读文件，而不是读聊天摘要
```

一个请求就是目录 `~/.local/state/hdship/req/<REQ>/`：
`task.md`、`meta.json`、`result.md`、`DONE`，遇到权限对话框还有 `blocked.txt`。

### 六种典型场景

| 场景 | 为什么接给另一个 agent |
|---|---|
| **跳仓库**：改 web 和固件两边 | 对方 pane 的 cwd 就在那个仓库，有它的工具链和约定 |
| **异构 agent 分工** | 写作交给 claude、本地工具链交给 agy，你这边没有那些能力 |
| **长任务派发**（构建/回归/批量采集） | 派出去后你结束这一轮，不用干等；完成时回调把你叫醒 |
| **上下文快满** | 独立的一块丢给新 pane，自己的上下文留给结论 |
| **取证再判断** | 派对方去查证据，你拿到文件再写结论，而不是转述二手信息 |
| **人工审批链** | 对方卡在权限对话框时，你读对话框、把选择权交回给人 |

跨运行时的接力也是安全的：每个请求会记下发出时的后端（`status` 的 `WHERE` 列），
`done` 用记录里的后端回调 A，而不是你当前 shell 的后端。

**不适合**：紧凑的「改一行 → 跑一次 → 看输出」循环。回调要等对方完成整轮（秒到分钟级），
那种循环应该直接驱动终端：`herdr pane run <pane> "cmd"` + `herdr pane read <pane> --source recent-unwrapped`。

### 配套命令

```bash
hdship status                      # 看板：REQ / 目标 / 状态 / 年龄 / 截止时间
hdship collect                     # 取回已完成的 result.md 并标记已读
hdship collect --wait 60 --json    # 阻塞等一分钟，机器可读
hdship watch <REQ> --timeout 30m   # 阻塞直到 DONE（走 herdr 事件，不轮询文件）
hdship inspect <pane>              # 结果不是不够，而是你看不懂时：三秒看清它的现场
hdship blocked <pane>              # B 卡在权限对话框：只读地读出对话框内容
hdship answer <pane> 1 --confirm   # 人已经决定了才用这个；没有 --confirm 会拒绝执行
hdship gc --older-than 7d          # 清理旧请求（顺手回收没有 meta.json 的损坏目录）
```

### 三个诚实的限制

1. **回调要等对方完成一整轮**。B 活着但很慢时，你只能 `status` 看过期，别用紧循环轮询。
2. **B 死了或额度用完**，请求会停在 `waiting`，回调永远不会来 —— `hdship status` 会把它标成 overdue。
3. **`blocked` 只能检测装有 herdr 集成的 agent**（`herdr integration status`）。否则状态读 `unknown`，回调不可靠。

### 和网关的关系

两者可以串起来，但职责不同：

```
外部消息 → hdshipd（队列/路由/重试）→ 会话 pane 里的 agent
                                              │ 发现“这活得让另一个仓库的 agent 做”
                                              ▼
                                       hdship send（人/A↔B 接力）
```

不要把 `hdship send` 当队列用（它没有重试和幂等），也不要把网关当接力用（它面向外部来源，
不处理「A 等 B」的语义）。

## 飞书接入

1. 开发者后台建自建应用，开机器人能力
2. **事件与回调 → 订阅方式 → 使用长连接接收事件**，添加事件 `im.message.receive_v1`
3. 权限：`im:message`、`im:message:send_as_bot`、`im:resource`（附件）、
   `im:message:readonly`（拉历史）；想收群里**所有**消息还要 `im:message.group_msg`（敏感权限，需审批）
4. 发布版本，把机器人拉进目标群
5. 长连接需要官方 SDK（protobuf 分帧，手写不现实）：

```bash
cd ~/.local/lib/hdshipd && npm i @larksuiteoapi/node-sdk    # ~42MB，只有 feishu 适配器需要
```

配置里填 `appId` / `appSecret`，重启服务。日志出现这两行就通了：

```
[feishu] authenticated on feishu as <机器人名> (ou_xxx…)
[feishu] long connection ready
```

**哪些消息会被处理**（两道独立的闸）：

| 闸 | 键 | 作用 |
|---|---|---|
| @ 门禁 | `mentionOnly` / `chatPolicies.<chat_id>.mentionOnly` | 群里是否必须被 @ 才处理；私聊不受此限 |
| 发送者门禁 | `allowedOpenIds` / `chatPolicies.<chat_id>.allowedOpenIds` | 谁有资格驱动 agent；空 = 不限 |
| 整群开关 | `chatPolicies.<chat_id>.enabled: false` | 这个群**完全不监听**（连附件和历史都不拉） |

「@机器人」和「@你本人」都算触发（`mentionOpenIds` 默认回落到 `allowedOpenIds`）。
每个群可以单独覆盖，例如只让产品群全收、技术群必须 @：

```json
"mentionOnly": true,
"chatPolicies": {
  "oc_product_group_id": { "mentionOnly": false }
}
```

## 渠道适配器是可插拔的

丢一个 `<name>.mjs` 到 `~/.config/hdshipd/channels/`，**热加载**，不用重启：

```js
export const meta = { name: "matrix", description: "…", mode: "pull" };

export async function start(ctx) {          // 入站（长轮询/长连接/子进程都行）
  ctx.ingest({ thread, body, title, target, idempotency_key });
}

export async function onProgress(ctx, row, text, seq) {  // 可选：流式
  // text 里只有「这一轮新出现的行」，不是整屏
}

export async function send(ctx, row, text) { // 出站：回答回到这个 source
}
```

`ctx` 提供 `config`（`config.json → channels.<id>`）、`kv`（SQLite 支撑的持久 KV）、
`files`（附件落盘 + 记录）、`signal`（关闭时 abort）、`ingest`、`log`/`warn`。
完整契约见 [`docs/channels.md`](docs/channels.md)。

三个内置适配器代表三种形态：

- `feishu` — 长连接入站、流式卡片、附件下载、拉历史补上下文
- `telegram` — `getUpdates` 长轮询，`sendMessage` 回传
- `process` — **不用写 JS**：spawn 一个命令，stdout 每行 JSON 就是一条消息

## 两种运行时：`hc` 与 `herdr`

hdship 不直接调用某个运行时。它通过 `bin/hdship-backend` 说话，那一层认识两种词汇：

| 后端 | 是什么 | 谁在用 |
|---|---|---|
| **`hc`**（默认） | `herdr-core`：terminals + labels，`send`/`wait`/`read`/`interrupt` | **herdr 桌面版** |
| `herdr` | 经典工作区服务：workspace/tab/pane/agent，`agent prompt --wait` | 终端版、以及已有 pane 布局的机器 |

```json
{ "backend": "hc" }        // 默认，可省略
{ "backend": "herdr" }     // 切回经典服务
```

也可以用环境变量覆盖：`HDSHIP_BACKEND=herdr hdshipd run`。查看当前生效的是哪个：

```bash
hdship-backend backend     # {"ok":true,"backend":"hc"}
hdshipd doctor             # backend 一行
```

### 后端层抽象了什么

上面所有代码只认这一套动词，不再区分运行时的资源模型：

| 我们的动词 | `hc` 实现 | `herdr` 实现 |
|---|---|---|
| `list` | `hc ls --json`（terminals + `status`） | `herdr agent list`（panes + `agent_status`） |
| `info` | `hc get` + `ls` | `agent get` + `pane process-info` |
| `read` | `hc read --lines N` | `pane read --source recent-unwrapped` |
| `prompt` | `hc send`（看 `started`）→ `hc wait`（拿最终 `status`） | `agent prompt --wait --until …`（原子） |
| `interrupt` | `hc interrupt` | `pane send-keys esc` |
| `open` / `close` | `hc run --bg --name …` / `kill`+`rm` | 建 workspace→tab→`agent start` / 关 tab |
| `events` | `hc events --json` | 裸 socket `events.subscribe` |

有意思的是两边各有胜负：`hc send` 会明确回报 `started: true/false`（"这个 prompt 被接受了吗"），而 `herdr` 的 `agent prompt --wait` 是原子的、没有"发出去了但没开始"的竞态。后端层把两者的差别关在里面。

### hc 上的 space / tab 是怎么表达的

hc 的 API 里没有 space/tab 原语（`hc schema` 搜不到 `space`/`tab`/`workspace` 任何字段），
但桌面版的界面上确实有。它用的是 **labels**：桌面版给自己的 terminal 打两个 id 加一个给人看的路径

```
hc get t1 → labels: { "herdr.space": "sp73b3…", "herdr.tab": "tb50f5…", "where": "~ / 1" }
```

`where` 就是界面上显示的「**空间 / 标签**」。它是普通 label，可以自己设 —— 所以网关在 `open` 时也照这个约定打标：

```
where = "message-boxes / feishu-oc-aaa-5b98"
```

这样网关建出来的会话就落在桌面版的 `message-boxes` 空间里，和其它 terminal 一样可见、可点进去接管。
`herdr.space` / `herdr.tab` 两个 id 由桌面版自己分配，我们不伪造。

### 通知：网关自己发，两种运行时一致

herdr 有插件事件，hc 没有插件面 —— 但 hc 的 `Status` 记录比她更细：

```
state:    idle, working, done, blocked, error
kind:     permission / question / auth     ← 只在 blocked 时给
msg:      程序自己说的话
progress: 0..100
```

所以桌面通知由网关直接发（`notify-send`，没有就退到 `dbus-send`），与运行时无关：

```json
"notifications": { "enabled": true, "onBlocked": true, "onDone": false }
```

只在**进入** blocked 的那一次弹（事件流会重复上报同一状态，去重过），标题里带上 `kind`
和 `msg`，正文给出行处理命令。

herdr 的插件仍然可用 —— 但它管的是**所有** herdr pane，网关只管自己的会话，所以同一个会话 pane
卡住时两边会各弹一条。职责划分、以及三种去重做法，见 [docs/notifications.md](docs/notifications.md)。

```sh
hdshipd notify-test     # 发一条试试，验证 notify-send / dbus-send 链路
```

### hc 上已知的降级

- **没有 transcript 路径**。`herdr` 会告诉你 agent 的会话 jsonl 在哪，网关能直接从里面捞最后一条 `stopReason: "stop"` 的回答；`hc` 不暴露这个，所以结果收获退化为「结果文件 → 屏幕尾部（带质量门）」。
- **没有插件面**。herdr 的桌面弹窗插件挂的是 `pane.agent_status_changed` 事件，hc 没有插件机制 —— 所以通知改由网关自己发（见下），效果一样。

## 消息落在哪：`message-boxes`

外部消息不会劫持你正在用的 pane。每个会话拿自己的目标，互不干扰：

```
herdr（经典服务）workspace  message-boxes
  ├─ tab  产品讨论群 · 5b98        → pane wC:p1   agent feishu-oc-aaa-5b98
  ├─ tab  p2p-a1b2c3 · 07e3        → pane wC:p2   agent feishu-p2p-a1b2c3-07e3
  └─ tab  telegram-12345 · a1b2    → pane wC:p3   agent telegram-12345-a1b2

hc（herdr-core）terminals                          where 标签
  ├─ t3   feishu-oc-aaa-5b98       pi   message-boxes / feishu-oc-aaa-5b98
  ├─ t4   feishu-p2p-a1b2c3-07e3   pi   message-boxes / feishu-p2p-a1b2c3-07e3
  └─ t5   telegram-12345-a1b2      pi   message-boxes / telegram-12345-a1b2
```

两种运行时都只接受一个**机器名**，后端层负责把它变成 pane 或 terminal。命名分两套，因为运行时对名字有限制（`[a-z0-9_-]`、小写、≤32 字符），而给人看的标签可以写中文：

| 用途 | 例子 |
|---|---|
| 机器名（运行时要求） | `feishu-oc-aaa-d340` |
| 标签（给人看） | `测试群A · d340` |

**什么都不用预建**。workspace、tab、pane、terminal、agent 任何一层缺失（第一次来消息、运行时重启、你手动关掉了）都会按需重建；目标还在但 agent 死了，会在原地重启它。

容量三层上限（`perConversation`）：每渠道 12 个、全局 24 个、可用内存低于 4096MB 就拒绝再起。
一个 agent 约 **220MB RSS**，所以内存地板才是真正保护机器的那个。空闲 120 分钟自动回收。

## 可靠性：三类「没反应」都踩过

外部消息的失败几乎都表现成「没回复」，但根因完全不同。这里的处理是打了实战补丁的：

| 失败形态 | 现象 | 处理 |
|---|---|---|
| agent 跑了个飞天命令 | `grep -rn … ~` 扫全盘 16 分钟 | `promptTimeoutMs`（默认 30 分钟）到点只 `esc` 一次，**不重新塞 prompt**（那会变成 steering 叠加） |
| 模型路由挂死 | 状态 `working`、屏幕在转圈、**session 文件 0 增长** | `stuckPane` 看门狗：20 分钟无产出 → esc；25 分钟 → SIGTERM agent（校验进程名，不误杀 shell），下次派发自动重建 |
| 我的派发逻辑自旋 | 5 万行日志、`attempts` 五万+ | 退避 + 节流：忙就 5~10 秒后再来，日志 10 秒一条 |
| agent 不按协议回传结果 | 消息永远挂着 | 三层收获（见下）+ 放弃时明确告知发送方 |
| 卡在权限对话框 | 代码层看不见 | `blockedTimeout` 5 分钟后主动回告，附上对话框内容和处理命令 |

**三层结果收获**（不依赖 agent 配合）：

1. 它按 prompt 要求写的 `results/<id>.md`
2. 否则读 `agent_session` 的 jsonl —— 每个 herdr 集成的 agent 都会把自己的transcript 写在那里；只认 `stopReason === "stop"` 的记录（`toolUse` 是过程评论，发给用户就是一堆推理文本）
3. 否则读屏幕尾部，且必须「像人话」（计时器、状态栏、`Elapsed 17m 0s` 一律拒绝）

还有一个容易忽略的点：**结果文件为空模板**（`根因：N/A / 改动：无`）会被当作没写，改从会话记录里取真实回答。

## 让 agent 自己会用：`docs/agent-skill.md`

网关给 agent 开了一个新入口，但 agent 本来不知道它存在。没有说明书时会出现两种典型浪费：
自己在 pane 里 `grep` 一遗找出入口，或者重复造一个已经很完备的队列。

所以仓库里带一份 agent 看的说明书（`docs/agent-skill.md`，安装后是
`~/.agents/skills/hdship/SKILL.md`）：

```bash
hdship skills install     # symlink 到 ~/.claude/skills 和 ~/.codex/skills
hdship skills status      # 确认已链接
```

`pi` / `agy` 直接从 `~/.agents/skills` 读，其他 agent 靠上面那些 symlink。

里面写的是 agent 真正需要知道的东西，不是用户文档：

| 内容 | 为什么 agent 需要 |
|---|---|
| `hdship send/done/collect` 的协议 | 否则它会把整段结论糊在聊天窗口里，而不是写进 `result.md` 让人读 |
| `message-boxes` 布局与双命名规则 | 否则它会随便找个 pane / terminal 干活，污染用户正在用的会话 |
| 权限对话框必须交给人 | 它现在知道 `hdship answer` 存在，但明白不能自己拍板 |
| 三类失败的区分 | 看到 `agent_prompt_stalled` 和 `timeout` 知道是不同的两件事 |
| token 不在 prompt 里 | 它不会去日志/session 里找凭据，也不会把它回显出来 |

实际效果：agent 拿到任务后会先查 `hdship status` 看有没有重复请求，卡在权限对话框时
会停下来告诉你“需要你点一下”，而不是默默重试或者猜一个选项。

## 安全

- 网关只监听 `127.0.0.1`，`/ingress` 要 bearer token
- token **不写进 prompt** —— prompt 里只有 `$(cat ~/.local/state/hdshipd/token)`（0600），否则它会进 pane 的 scrollback 和 agent 的 session jsonl
- 附件落盘有路径穿越防护（`../../etc/passwd` → 落在消息自己的目录里），名字自动去重
- 发送者白名单默认建议打开：清空 `allowedOpenIds` 意味着那个群里任何人都能让 agent 在你机器上跑命令

## 排障速查

```bash
hdship-backend backend            # 当前驱动哪个运行时（hc / herdr）
hdshipd doctor                    # 环境 / 后端 / 适配器 / 队列
hdshipd channels                  # 适配器钩子 + 生效配置（密钥脱敏）
hdshipd box list                  # 会话目标 + 容量
hdshipd stuck-check               # 每个 working 目标是否在产出（只读）
hdshipd preview-prompt <thread>   # agent 到底会收到什么 prompt
hdshipd progress-preview <target> # 流式卡片会显示什么
hdshipd reload                    # 重扫适配器目录
hdshipd blocked-notify            # 立刻发一次「卡住了」回告
hdshipd notify-test               # 验证桌面通知链路（notify-send / dbus-send）
hdshipd config                    # 生效的完整配置
```

日志里几个关键行：

| 日志 | 含义 |
|---|---|
| `hdshipd up … backend=` | 启动时选定的运行时 |
| `[feishu] long connection ready` | 长连接建立 |
| `[feishu] mention gate: …` | 启动时装载的 @ 门禁与触发名单 |
| `[feishu] chat policies: …` | 每个群的策略 |
| `ignored group message … mentions=[…] triggers=…` | 消息到了但被门禁挡掉（含正文预览，能自证原因） |
| `defer <id>: <target> is working` | 目标忙，退避重试 |
| `harvested <id> … — no result file` | agent 没回传，网关自己捞的 |
| `stuck pane …: no session growth for Nm — esc sent` | 看门狗动手了 |
| `watching <target> for progress` | 开始监控一个可能卡死的目标 |

## 依赖与约束

- node ≥ 22（用到 `node:sqlite`；开发时在 24 上跑）
- 一个 agent 运行时：`hc`（herdr-core，桌面版）或 `herdr`（经典服务），选其一
- bash ≥ 4
- 零 npm 依赖，**唯一例外**是飞书入站需要的 `@larksuiteoapi/node-sdk`（protobuf 长连接，可选）
- 单机单用户设计：没有多租户、没有鉴权体系之外的隔离

## 仓库结构

```
bin/hdship             agent↔agent 接力 CLI
bin/hdshipd            网关守护进程
bin/hdship-backend     运行时接缝（hc / herdr）
channels/              内置渠道适配器（热的，改完即生效）
herdr-plugin/          herdr 通知插件（agent 卡住时弹窗）
docs/channels.md       适配器契约
docs/notifications.md  两个通知来源的边界
docs/agent-skill.md    agent 侧的说明书（SKILL.md）
examples/              配置样例
install.sh             安装 / 备份 / 提示后续步骤
LICENSE                MIT
```

## 为什么代码长这样

它是一边踩坑一边长出来的，几个决定值得写下来：

- **队列和状态放 SQLite**，不放散落的文件 —— 幂等键、重试次数、「每 pane 只有一个 turn」都需要事务
- **派发前先抢占**：解析目标可能很慢（要创建 pane），期间 500ms 的泵不能把同一行再捞一次
- **超时只中断一次，不重发**：往忙着的 agent 里塞 prompt 是反效果
- **收获要看 `stopReason`**：`toolUse` 是过程评论，不是答案
- **看门狗看 session 文件增长**，不看状态位 —— 卡死的 pane 会一直自称 `working`

## License

[MIT](LICENSE)
