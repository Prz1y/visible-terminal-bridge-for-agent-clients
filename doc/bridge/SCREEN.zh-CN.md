# 结构化屏幕与只读订阅

[English](SCREEN.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

使用版本匹配的协议 3 Broker 和客户端。使用新的屏幕格式前，在 `hello.requireCapabilities` 协商 `subscribe` 和 `unsubscribe`。执行 `node src/schema.js` 导出机器可读的 Schema。公开协议中的行列索引都从零开始。

## 快照

`snapshot({session, structured: true})` 在完整文本快照中增加 `grid`。每行包含 `wrapped` 和 `runs`。从左到右读取各段。每个单元格是一个字符串，占 `width` 列（1 或 2）。宽字符占两列，不额外放第二个占位符。组合码点全部保留在原单元格。空字符串占一个空白列。文本 `lines` 省略末尾的空单元格，保留明确写入的空格。Broker 使用已安装的 `@xterm/headless` 的字符宽度和组合规则，可能与具体查看器的字体或 Unicode 版本不同。

```json
{"wrapped":false,"runs":[{"width":2,"cells":["界"],"fg":"#0a141e","bg":44,"styles":["bold","underline"]},{"width":1,"cells":["A","é",""]}]}
```

省略 `fg` 或 `bg` 表示终端默认颜色。数字为 0–255 的调色板索引，字符串为十六进制 RGB。没有 `styles` 表示无样式。样式包括 bold、dim、italic、underline、blink、inverse、invisible、strikethrough 和 overline。不会向查看器重放超链接目标、原始 OSC 或设备控制字符串。查看器收到相同网格及用于兼容的、已清理的 SGR `rows`。所有文本都按不可信数据处理。

`cursor` 包含 `col`、`row` 和 `visible`。等待自动折行时，`col` 可以比最后一列大一。`buffer` 为 `normal` 或 `alternate`。`modes` 含 `applicationCursorKeys`、`applicationKeypad`、`bracketedPaste`、`sendFocus`、`mouseTracking` 和 `sgrMouse`。Headless 6 的公开解析回调能反映控制可见性和 SGR 鼠标单元格编码的 DECSET/DECRST 变化。模型不包含像素级鼠标上报、光标形状或闪烁阶段。只有 Broker 解析器回应设备查询。

可选的 `history` 取值 1–1000，需要 `history` 权限，返回最近可用的回滚文本行和完整可见屏幕。之后的调用者不会通过快照缓存取得这份历史。`wait` 和输入的 `observe` 使用同一文本屏幕，并在匹配文本时按逻辑拼接软换行行（`wrapped: true`），不插入人为换行。匹配、回显、静默期或版本变化均不能证明命令成功。

使用[要求对话 ID 的 Agent 授权](ACCESS.zh-CN.md#多个对话共用一份授权)时，`snapshot` 和 `wait` 都要带上 `conversationId`。交接后须在当前租约下重新读取，订阅事件不能替代这次读取。

## 订阅与恢复

`subscribe({session, since?})` 需要对应范围的 `read` 权限。结果包含绑定到此连接的 `subscriptionId` 和初始结构化 `snapshot`。同一连接对每个会话最多订阅一次，总共最多八个订阅。用同一连接调用 `unsubscribe({subscriptionId})` 返回 `{unsubscribed:true}`。断开或忘记终端也会移除订阅。登记和观察都不会创建视图、改变尺寸、取得租约或提交按键。

Broker 按连接标准序列发送 `screen` 事件，其中有 `viewId:null`、`subscriptionId`、`info` 和 `kind`。通过 `info.control` 和 `info.status` 读取控制代次和会话状态。即使屏幕版本未变，也以初始快照和最近事件的 info 为准。

| kind | 含义 |
| --- | --- |
| change | 新的结构化快照或增量。一次渲染可以合并多次写入。 |
| control | 租约或人工控制状态变化，不带屏幕。 |
| closing, close-failed | 按会话实际状态跟进，包括关闭失败。 |
| exited, lost | 最终状态，有权限时附最后快照。lost 没有确认退出信息。 |
| privacy | 丢弃缓存内容。仅当允许披露时，事件才带全新的完整可见画面。 |
| forgotten | 订阅结束。 |

按实例、会话和订阅分别维护模型。完整快照（`incremental:false`）会替换之前的模型。应用增量时，先核对会话及 `baseRevision === model.revision`，再将旧文本和网格向上移动 `scrollUp` 行（缺省为零）。随后对每项变化，将 `lines[change.row]` 替换为 `change.text`，将 `grid[change.row]` 替换为 `change.cells`，复制新版本、光标、模式及元数据。变化列表可以为空。仅样式改变也可替换整行。纯文本 `snapshot` 不含网格和单元格变化。

只有保留同一实例、同一会话的模型时才传 `since`。缓存最多保留 32 个版本，大网格会更少。尺寸变化、切换缓冲区、请求历史、私密状态变化、用纯文本基线请求结构化数据或版本已丢失时都会返回完整画面。重连开启新的事件序列。遇到序号缺口或基线不符，丢弃模型，省略 `since` 重新订阅。先对照该连接的所有事件，包括查看器和生命周期事件，再按订阅过滤。沿用旧实例保护条件会返回 `STALE_INSTANCE`。重新发现并明确选择新目标后再请求完整屏幕。

出现背压时，Broker 为每个观察者保留一条重新同步请求。下次排空时发送获准的最新完整画面。控制、私密和生命周期通知保持顺序。超过协议的 8 MiB 发送上限会断开连接，包括单条消息过大时。重连可获取当前状态。追溯断线期间的状态变化需要事先启用[审计日志](AUDIT.zh-CN.md)。

先运行 `node test/screen.js` 检查解析器、渲染器、披露和慢速读取，再在获准的测试环境运行 `node test/screen-wire.js` 验证真实 PTY 和公开协议。
