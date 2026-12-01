# 通知：两个来源，各自的边界

hdship 里能弹桌面通知的地方有两个，**它们不是二选一，而是各自覆盖不同范围** ——
用错了会同一个 pane 弹两条。

| | herdr 插件 `me.hdship.notify` | 网关 `hdshipd notifications` |
|---|---|---|
| 谁在发 | herdr 每次状态变化 fork 一个 `node` | 常驻的网关进程 |
| 覆盖范围 | **所有 herdr pane**（含你手工开的、别的 agent 的） | 只有 hdship 自己的会话目标 |
| 运行时 | 仅 herdr（hc 没有插件机制） | hc 和 herdr 都行 |
| 触发状态 | `blocked`（critical）、`done`（normal） | `blocked`，可选 `done` |
| blocked 附带 | pane + agent + 标题 | 再加 hc 的 `kind`（permission/question/auth）和 `msg` |
| 正文有处理命令 | 没有 | 有 `hdship blocked <t> → answer <t> <键> --confirm` |
| 去重 | 按事件（herdr 每个变迁发一次） | 按「进入」状态去重 |
| 手动开关 | 3 个 action，随时可用 | 改配置 + 重启 |
| 依赖 | 只要 herdr 在跑 | 需要 hdshipd 在跑 |

一句话分工：**插件管「其它所有 pane」，网关管「自己的会话」**。所以 hdship 的会话 pane
卡住时两边都会弹 —— 这是目前唯一需要留意的重复。

## herdr 插件

装在 `~/.herdr-plugins/hdship-notify/`，链接方式是 `herdr plugin link <dir>`。

### 事件钩子

```toml
[[events]]
on = "pane.agent_status_changed"
command = ["node", "notify.mjs", "event"]
```

插件事件钩子是**全局的**（不需要 pane_id，这点比裸 socket API 方便）。`notify.mjs` 收到后：

| 状态 | 行为 |
|---|---|
| `blocked` | 弹「herdr: 权限申请待处理」，critical |
| `done` | 弹「herdr: agent 完成」，normal |
| `idle` / `working` | 只写日志 |

通知用 `notify-send`，没有就退到 `dbus-send`（NixOS 上通常没有 notify-send）。

### 三个动作

```sh
herdr plugin action invoke me.hdship.notify.toggle    # 开关
herdr plugin action invoke me.hdship.notify.enable
herdr plugin action invoke me.hdship.notify.disable
```

开关是文件 `$HERDR_PLUGIN_STATE_DIR/enabled`（不存在 = 开启）。
事件日志在 `$HERDR_PLUGIN_STATE_DIR/notify.log`，每条状态变迁一行。

## 网关通知

```json
"notifications": { "enabled": true, "onBlocked": true, "onDone": false }
```

由 `hdshipd` 在事件流里看到 `blocked` 时发，走同样的 `notify-send` → `dbus-send` 链路。
只在**进入** blocked 的那一次弹（事件流会重复上报同一状态）。

hc 的 `Status` 记录比她细，所以 hc 上弹窗标题能带出卡在哪一类授权：

```
state:    idle / working / done / blocked / error
kind:     permission / question / auth      ← 只在 blocked 时给
msg:      程序自己说的话
```

验证链路：

```sh
hdshipd notify-test        # 发一条，退出码 0 = 通
```

## 想避免双弹，三种做法

1. **让插件跳过 hdship 的会话 pane**（推荐，约 15 行）：插件拿到 pane id 后查一次它的
   workspace，如果是 `message-boxes` 就静默。边界写进代码，长期不会互相干扰。
2. **herdr 上关掉网关通知**：`"notifications": { "enabled": false }`，插件接管。
   代价是丢掉 `kind` / `msg` 和正文里的处理命令。
3. **接受偶尔两条**：功能没错，只是噪音。

当前实现是「两者都开」，也就是第 3 种。
