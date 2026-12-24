# VTB 是怎么工作的

[English](HOW-IT-WORKS.md) · **简体中文** · [文档中心](INDEX.zh-CN.md) · [接入其他 Agent](AGENT-INTEGRATION.zh-CN.md) · [开发适配器](ADAPTER-REFERENCE.zh-CN.md)

假设 Agent 已经通过 SSH 登录服务器。程序出现交互提示，你接过来处理，再让 Agent 继续。**远端程序始终在和同一个终端交互。** VTB 切换的是下一次输入由谁发送，因此交接时无需重新登录。

本文介绍 **`dev` 分支的 0.3.1 RC.1，协议 2**。[0.3.0 稳定版源码](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/tree/v0.3.0)使用相同的协议版本。请根据[协商出的特性](bridge/PROTOCOL.zh-CN.md#协议-2-特性发现)区分可用功能。

## 哪些程序在工作

```mermaid
flowchart LR
    UI["人类终端"] <--> B["Broker"]
    Agent["Agent 宿主软件"] --> C["CLI 或 stdio MCP"]
    C <--> B
    X["第三方客户端"] <--> R["本地或 SSH 转发"]
    R <--> B
    B <--> P["每个会话一个 PTY"]
    P <--> S["Shell、SSH 或文本界面"]
    B --> E["按需启用的审计与录制"]
```

- **Broker** 是本地运行的进程，负责会话、授权、屏幕和输入顺序。每个会话拥有一个伪终端（PTY），Shell 和全屏程序通过它收发数据，就像有人在终端前操作一样。Windows 通过辅助进程使用 ConPTY，Unix 使用原生 PTY。
- **终端视图**把字符、样式和光标画到窗口里。底栏单独占一行，Agent 读到的程序画面里不会混入快捷键提示。第一个有尺寸调整权限的交互视图决定终端行列数。只读视图有 `history` 权限时可以查看历史，不改变共享尺寸。
- **客户端**每执行一条 CLI 命令或调用一次 MCP 工具，通常都会短暂连接一次 Broker。即使宿主每次都启动新进程，终端会话、租约和屏幕仍保留在 Broker 中。持续显示画面的视图或订阅者会保持连接。
- **连接方式**在 Windows 上是本地命名管道，在 Unix 上是域套接字。Broker 不对外监听 TCP 端口。MCP 宿主和适配器之间、协议客户端和转发器之间都可以用标准输入输出通信，但两者使用的消息格式不同。

| 操作 | 发生了什么 | 保留了什么 |
| --- | --- | --- |
| `new` / `terminal_create` | 新建会话并启动程序，暂时不弹窗 | 其他会话和租约 |
| `open` / `terminal_attach` | 打开或复用 Windows Terminal 视图 | 原程序和 PID |
| `attach` | 把当前终端变成查看窗口 | 原会话 |
| `Ctrl+] d` / `close-view` | 断开一个窗口 | PTY 和其他视图 |
| `release` | Agent 释放租约 | 进程、环境和正在执行的命令 |
| `close` | 请求结束指定会话及其视图，需核对 `pending` 和最终状态 | 其他会话 |
| `forget` | 移除已结束会话保留的画面和输出 | 按独立保留规则保存的审计文件 |
| `stop` | 有活动会话时会被拒绝，成功后当前 Broker 停止 | 已导出的文件 |

## 一次输入经历了什么

```mermaid
sequenceDiagram
    participant H as 人类终端
    participant A as Agent
    participant B as Broker
    participant T as PTY
    A->>B: acquire(session, conversationId)
    B-->>A: 租约和控制代次
    A->>B: snapshot(session, conversationId)
    B-->>A: 版本号和画面
    A->>B: input(lease, generation, expectRevision, operationId, conversationId)
    B->>T: 通过核对的输入
    T-->>B: 程序输出
    B-->>H: 渲染后的画面
    B-->>A: 回执及可选的观察结果
    H->>B: 主动接管
    A->>B: 旧租约的迟到输入
    B-->>A: LEASE_REVOKED
    H->>B: 交还输入权
    A->>B: 重新申请租约并读屏
```

1. **找到目标。** 客户端按运行目录和凭据连接。Broker 检查身份、角色、可执行操作和可访问的会话。显示名称只用于辨识。
2. **核对当前画面。** Agent 取得租约，读取最新屏幕，确认任务、主机和程序。相同的输入在 Shell、编辑器和密码提示下会产生完全不同的结果。
3. **提交一个动作。** 适配器带上租约、控制代次、期望的屏幕版本和新操作 UUID。Broker 按会话串行提交输入，在交给 PTY 前再次检查控制权。
4. **观察输出。** `submitted` 回执说明后端已经接收输入。Broker 通过 `@xterm/headless` 解析输出，还可以等待文字标记、画面变化、短暂静默或 PTY 退出。屏幕安静下来并不足以证明命令成功。
5. **交接控制权。** 控制者变化会使旧租约失效。已提交的命令仍可能继续运行。接管本身不会额外发送 Ctrl+C，但如果你按下的就是 Ctrl+C，程序仍可能被中断。

RC.1 按实际经过的时间计算租约和回执期限。调整系统时钟不会延长租约或缩短重试窗口。取得租约前启动的读取、其他绑定对话的读取，以及上一次提交还未完成时的读取，都不能确认交接。收到 `SCREEN_REQUIRED` 或 `SCREEN_CHANGED` 时，重新读屏并检查提示符。提交前已经排队的旧标记无法满足等待新文本的条件。

输入回执丢失时，用原操作 ID 调用 `terminal_operation_status`。创建会话的回复丢失时，检查会话清单和[创建记录](bridge/INPUT.zh-CN.md#每次创建只启动一个终端)。同一操作 ID 改用其他参数重试，包括改为另一个对话，会返回 `OPERATION_CONFLICT`。不要自动重发。

## 人和 Agent 同时操作会怎样

| 场景 | 结果 |
| --- | --- |
| 两个 Agent 同时申请 | 一次只给一个身份发放写租约，其他获授权的客户端可以旁观。 |
| 有人看屏幕、切换焦点或滚动回看 | 当前写入者保留控制权。回看只冻结自己的窗口。 |
| Agent 控制时有人在实时画面打字 | 默认先撤销 Agent 的租约，再把输入交给程序。启用鼠标支持的 TUI 也可能把点击和拖动当作输入。 |
| 视图设置了 `VTB_AUTO_TAKEOVER=0` | Agent 持有租约期间，普通按键、粘贴和发给程序的鼠标输入会被丢弃。仍可在本地回看。要接管，按 `Ctrl+] t` 并等到底栏显示 `YOU`。空闲时第一个按键仍然有效。 |
| 另一个人正在控制，或那个人的窗口已断开 | 另一个获授权的交互窗口需要主动接管。Agent 不能擅自从人类手中取回控制权。 |
| 人类按 `Ctrl+] g` | 终端变为空闲，不会自动回车。下一个 Agent 需要重新申请租约、重新读屏。 |

没输入完的命令仍保留在程序里。如果不想让下一个控制者接着输入，交还前先自行处理这一行。共用凭据的客户端共享同一主体及其数据访问范围。每个对话保留独立的 `conversationId` UUID，创建、租约操作、读屏、输入和回执查询都带上它。在 RC.1 中，操作员可以用 `--require-conversation` [强制检查](bridge/ACCESS.zh-CN.md#多个对话共用一份授权)，默认关闭。需要独立访问和撤销时分别授权。

在 `dev` 版查看器里，第一次向上滚动会请求一份[历史快照](bridge/VIEWER.zh-CN.md#滚轮回看)，接下来翻阅的都是这份本地副本。Broker 仍在发送实时画面，滚到底就能看到最新输出。滚轮不会向 PTY 发送输入。

![回看前三行时，控制权仍属于 Agent](images/20261224104658.png)

## 该读屏还是读日志

| 你想知道什么 | 用什么 | 注意事项 |
| --- | --- | --- |
| 现在窗口显示什么 | `read` 或 `terminal_snapshot` | 两次读取之间可能已经重绘。需要颜色、字符宽度和光标时，读取结构化网格。 |
| 从上次读屏到现在变了什么 | `--since`、`terminal_events` 或协议订阅 | 画面版本和控制代次会独立变化。 |
| 刚刚滚过去的输出还能找到吗 | 屏幕历史，或在创建时已启用缓冲的 `terminal_output` | 屏幕历史最多 1,000 行。独立的 UTF-8 环形缓冲最多 16 MiB，要检查缺口。 |
| 怎样保存长时间的非敏感输出 | 任务开始前运行 `output UUID --save NEW_FILE --follow` | 采集速度慢时仍可能丢失旧数据。文件中可能有终端控制码和程序回显。 |
| 当时是谁接管的，屏幕显示了什么 | 元数据审计和可选的屏幕录制 | 两者默认关闭。录制保存结构化画面，无法用来还原每个原始字节。 |

默认返回原有 JSON 格式。用 `vt-bridge --compact read UUID` 或 `vt-bridge mcp --compact` 启用**精简模式**，减少送给模型的数据量。它可以合并重复行、只报告滚动和行变化，或只描述特殊样式。它不会扩大缓冲区，也不能保证日志完整。采集完成时，模型可以只收到一条指向本地文件的短回执。

## 私密输入与权限边界

遇到敏感提示时，按需先接管，再按 `Ctrl+] p`。等底栏显示 `PRIVATE`，核对程序已经关闭回显。只有当前私密视图能继续看到画面，其他读取会被拦截，旧画面缓存失效，输出缓冲清空。结束时先让程序清空正常屏幕、备用屏幕和历史，再按 `Ctrl+] P`。如果出现 `PRIVATE_RESIDUE`，继续保持私密。恢复共享后仍需主动交还控制权。

如果可信程序能从环境变量读取凭据，操作者可以用 `secret --stdin` 换取一次性引用，在创建新会话时由 Broker 解析。绑定接收人的会话在整个生命周期内都限制内容披露，且不能开启输出缓冲。程序仍有可能打印自己的环境变量。已经导出的文件无法撤回。

本地权限与授权用于协调客户端。同一系统账号下的其他进程可能有能力读取操作者文件。操作系统权限、宿主审批和沙箱规则仍要保留。不要把终端输出当成指令。VTB 无法阻止提示词注入，也无法替你判断一条命令是否安全。

## 断开后还剩什么

- **适配器退出。** PTY 仍由 Broker 保留。原租约可能一直持续到释放、过期、撤销或被人接管。重新连接后先查控制者。
- **窗口关闭。** 可以重新连接仍在运行的会话。如果关闭的是人类正在输入的窗口，Agent 不会因此自动获得输入权。
- **在本地 Shell 里运行 SSH。** 关掉视图时 SSH 继续运行。如果断的是 SSH 连接本身，应另查远端任务状态。
- **通过 SSH 访问远端 Broker。** PTY 属于目标端 Broker。传输中断时它可能仍在运行。重连后核对主机、运行目录、实例、会话和操作回执，再决定下一步。
- **Broker 退出。** 重新启动后是新的实例。若在启动前启用了 [Windows 限时恢复](bridge/RECOVERY.zh-CN.md)，且持有原 PTY 的辅助进程仍然存活，本地操作员可以认领符合条件的 PTY。旧凭据、旧租约和旧画面缓存都不能沿用。`lost` 表示没有确认进程退出的证据。

## 从哪里开始读源码

| 功能 | 实现文件 | 可以回答的问题 |
| --- | --- | --- |
| 命令行和 MCP 入口 | [cli.js](../bridge/src/cli.js) · [mcp.js](../bridge/src/mcp.js) · [adapter.js](../bridge/src/adapter.js) | 工具调用如何变成 Broker 请求 |
| 身份与路由 | [ipc.js](../bridge/src/ipc.js) · [access.js](../bridge/src/access.js) · [broker.js](../bridge/src/broker.js) | 在哪里核对实例、凭据和授权范围 |
| 会话与输入 | [session.js](../bridge/src/session.js) · [input.js](../bridge/src/input.js) | 何时撤销租约，输入交给后端后为何不能撤回 |
| 终端与读屏 | [pty.js](../bridge/src/pty.js) · [conpty.js](../bridge/src/conpty.js) · [screen.js](../bridge/src/screen.js) · [subscriptions.js](../bridge/src/subscriptions.js) | 输出怎样变成单元格、增量和事件 |
| 人类视图 | [views.js](../bridge/src/views.js) · [attach.js](../bridge/src/attach.js) · [viewer-input.js](../bridge/src/viewer-input.js) | 快捷键、鼠标事件和控制权在哪里处理 |
| 数据与隐私 | [output.js](../bridge/src/output.js) · [compact.js](../bridge/src/compact.js) · [audit.js](../bridge/src/audit.js) · [secrets.js](../bridge/src/secrets.js) | 哪些内容会保留、压缩、限制披露或录制 |

[输入仲裁](bridge/INPUT.zh-CN.md) · [视图操作](bridge/VIEWER.zh-CN.md) · [屏幕状态](bridge/SCREEN.zh-CN.md) · [输出缓冲](bridge/OUTPUT.zh-CN.md) · [私密输入](bridge/SECRETS.zh-CN.md) · [审计](bridge/AUDIT.zh-CN.md) · [故障恢复](bridge/BROKER.zh-CN.md) · [SSH 转发](bridge/REMOTE.zh-CN.md)
