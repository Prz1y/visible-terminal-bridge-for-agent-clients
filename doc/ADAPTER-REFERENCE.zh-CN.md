# VTB 适配器开发参考

[English](ADAPTER-REFERENCE.md) · **简体中文** · [接入指南](AGENT-INTEGRATION.zh-CN.md) · [工作原理](HOW-IT-WORKS.zh-CN.md) · [文档中心](INDEX.zh-CN.md)

本文面向开发 Agent 框架、桌面应用或工具执行器的读者，适用于 VTB 0.5.0-dev.0 和 **协议 3**。VTB 0.4.0 正式版使用协议 2，需要配套组件。使用可选行为前，直连或中继客户端请核对 `hello.capabilities`，CLI/MCP 客户端请核对已认证发现结果中的 `capabilities.features`。先新建一个可以随时结束的测试终端，按[接入指南](AGENT-INTEGRATION.zh-CN.md#准备一个测试会话)分配独立凭据。具体字段以[公开协议](bridge/PROTOCOL.zh-CN.md)和[协议定义源码](../bridge/src/protocol.js)为准。

## 选择调用接口

- **CLI**。通过参数数组启动程序，把标准输出解析为 JSON，核对退出码，单独处理标准错误。通过标准输入传递租约。`attach` 需要真实交互终端。`logs --jsonl` 和 `relay` 使用流式格式。
- **MCP**。使用给定的环境启动 `node /absolute/path/to/cli.js mcp --compact`。写入模式下，若 GUI 宿主默认继承 `System32` 或 IDE 安装目录，可传入 `--default-cwd DIR`（或设置 `VTB_DEFAULT_CWD`）。`terminal_create` 显式传入的 `cwd` 始终优先。用 MCP SDK 完成初始化、`tools/list` 和 `tools/call`。VTB 把工具处理结果序列化到文本内容项里。解析前检查 `isError` 和内容类型，另行处理 SDK 参数校验错误和传输故障。本机默认目录使用已存在的绝对路径。通过 SSH 中继连接 Broker 时，仅显式启动参数 `--default-cwd` 会传给目标端作为默认值，每次创建仍可指定 `cwd`。MCP 适配器复用最多八个已认证连接，每次调用独占一个连接，更高的并发需等待空闲连接。取消调用会终止对应连接及其待处理的读取。若写入结果未知，仍需调用方核实。
- **Relay**。使用明确授权的委派身份启动 `node /absolute/path/to/cli.js relay`，逐行交换 VTB JSON 消息。自研客户端可以只用这个公开入口，无需导入 VTB 内部模块。
- **本地 IPC**。如果需要自己管理原生传输，可以直接连接私有端点。客户端负责核对运行目录及凭据归属，协商协议 3，处理事件和重连。[直接连接示例](bridge/PROTOCOL.zh-CN.md#最小本地示例)

## 接口对照表

| CLI | MCP | 协议 3 | 说明 |
| --- | --- | --- | --- |
| `info` / `list` | `terminal_info` / `terminal_list` | `info` / `list` | 检查实例与授权范围。 |
| `new` | `terminal_create` | `create` | 新建 PTY，支持可选开窗、退出保留及公开创建标签。创建者获得该会话的访问范围。 |
| `open` | `terminal_attach` | `open` | 打开或复用桌面视图，检查状态。 |
| `focus` / `close-view` | `terminal_focus` / `terminal_close_view` | `focus` / `close-view` | 操作目标是 viewId。 |
| `read` / `wait` | `terminal_snapshot` / `terminal_wait` | `snapshot` / `wait` | 读取完整画面、结构化网格、增量或等待指定文字。 |
| `events` | `terminal_events` | `subscribe` / `unsubscribe` | 适配器调用有等待上限，协议订阅可以保持连接。 |
| `acquire` / `renew` / `release` | `terminal_acquire` / `terminal_renew` / `terminal_release` | `acquire` / `renew` / `release` | 租约属于特定授权身份及绑定的对话，申请时可返回交接读屏快照。 |
| `line` / `text` / `key` | `terminal_input` | `input` | 三选一。文本匹配后可等 `settleQuietMs`。本机适配器提供[命令回执和引导应答](bridge/CLIENTS.zh-CN.md#命令回执与引导应答)。 |
| `operation-status` | `terminal_operation_status` | `operation-status` | 用提交时的身份查询输入 UUID。 |
| `output` | `terminal_output` | `output` | 按字节位置读取捕获内容。写本地文件由 CLI 完成。 |
| `secret-status` | `terminal_secret_status` | `secret-status` | 只能查引用状态。 |
| `logs` | `terminal_logs` | `logs` | 读取授权范围内的审计元数据。 |
| `logs --recording` | `terminal_replay` | `logs` | 用 recording=true 读取屏幕录制。 |
| `close` / `forget` | `terminal_close` / `terminal_forget` | `close` / `forget` | 结束会话、移除已结束的记录是两个动作。 |

MCP `terminal_attach` 通过 `open` RPC 打开桌面视图。在当前终端里持续显示画面的原生前端才会在长连接上调用 `attach`，渲染初始画面，按需发送 `view-ready`，再处理 `frame`、`control`、`exit`、`lost` 和 `detach` 事件。`human-input`、`human-takeover`、`human-grant`、`human-private` 和 `resize` 属于人类视图操作，不能借这些接口替 Agent 输入。

启动 Broker、管理授权、注册秘密值和停止 Broker 通过本地操作员命令实现。详见[访问控制](bridge/ACCESS.zh-CN.md)和[会话生命周期](bridge/BROKER.zh-CN.md)。

### 可选参数与能力

| CLI 用法 | MCP 工具参数 | 协议特性或使用条件 |
| --- | --- | --- |
| `new --attach [--tab-of VIEW_UUID] [--read-only]` | `terminal_create` 中的 `attach: true`、`attachOptions: {tabOf, readOnly}` | `create.autoAttach` 及受支持桌面宿主上的 `open` 权限。检查会话字段和 `view` 或 `attachError`。`--no-attach` 或 `attach: false` 可覆盖已配置的默认开窗行为。 |
| `new --hold-on-exit onError` | `terminal_create` 中的 `holdOnExit: "onError"` | `create.holdOnExit`，另外两个值为 `never` 和 `always`。 |
| `new --target LABEL --remote-task LABEL` / `list --creation-context` | `terminal_create` 中的 `creationContext: {target, remoteTask}` / `terminal_list` 中的 `creationContext: true` | `create.creationContext` 及 `list.creationContext`。仅记录明确提供的公开标签。用 `createdBy` 查创建者、`control` 查当前控制权。 |
| `acquire --include-snapshot --history N` | `terminal_acquire` 中的 `includeSnapshot: true`、`history: N` | `acquire.includeSnapshot`，需要 `read`，N 非零时另需 `history`。 |
| `line --until MARK --settle-quiet-ms N` | `terminal_input` 中的 `observe: {text: "MARK", settleQuietMs: N}` | `wait.fresh` 和 `input.settleQuietMs`，N 的范围为 100–2000 毫秒。 |
| `line --capture MODE` | `terminal_input` 中的 `capture: MODE` | 本机适配器的工作流，使用受保护的输入及订阅。 |
| 仅 MCP | `terminal_input` 中的 `replies: [{prompt, answer}]` | 本机适配器的工作流，由操作员在 `vtbtui` 的详情中启用。 |

上述 MCP 字段区分大小写。`capture`、`replies` 和 `compact` 等适配器参数由 CLI/MCP 自身处理。直连和中继客户端使用 Schema 中定义的原始 RPC 字段。调用 VTB 前按宿主自身的约定传递参数。

## 权限对照表

先确定角色和会话范围。`--allow` 可重复使用，一旦指定就要列出**全部**需要的权限。操作已有窗口时，可能还要提供 `--view VIEW_UUID`。作用域默认是空的。创建者自动获得新会话的访问范围。

| 任务 | 所需权限与条件 |
| --- | --- |
| 旁观指定会话 | 观察者身份、`read` 和 `--session UUID` |
| 向已有 Shell 输入 | Agent 身份加 `read`、`lease`、`input`。MCP 还要允许写入并带上 `--allow-write`。 |
| 读屏幕历史或 PTY 输出 | `read` 和 `history`。PTY 合流输出缓冲区需要创建时开启 `captureOutput`。 |
| 采集前台命令 | Agent 的 `read`、`lease`、`input` 和 `history`。本机适配器将日志写入私有操作目录。 |
| 应答固定提示 | Agent 的 `read`、`lease` 和 `input`，本地操作员还需在 TUI 中为该会话启用引导应答。 |
| 创建 Shell | `create`。捕获输出另需 `history`，使用一次性环境引用另需 `secret-use`。两种启动方式互斥。 |
| 管理桌面窗口 | 开窗需要 `read`、`open`，聚焦或分离使用对应视图的 `focus` 或 `close-view`。关闭其他身份的视图另需 `close-others`。 |
| 读审计和录制 | `read` 和 `audit`。读取内容还需 `history` 和 `recording`。对应数据流须已开启。 |
| 结束正在运行的会话 | `close`、准确的 UUID、当前租约、用户明确授权和确认参数。委派 CLI 通过管道把租约传给 `close UUID --confirm --stdin`。 |
| 清除已结束会话的记录 | 先保存证据，再使用有 `forget` 权限的身份和准确的 UUID。 |

授权决定允许做哪些事，租约决定现在轮到哪个 Agent 输入。显示名称、`--agent` 参数和工具名称都不能代替这两项检查。人类视图和本地操作者的权限见[角色表](bridge/ACCESS.zh-CN.md#授权规则)。

## 安全提交一次输入

在同一个操作者 PowerShell 窗口里，先按[本地 CLI 配置](AGENT-INTEGRATION.zh-CN.md#b-通过本地命令接入)准备 `agent` 写入身份。沿用配置步骤生成的 `$chat`。下面的示例只用于临时 PowerShell 演示会话。先确认提示符空闲、会话 UUID 和 PID 正确。

```powershell
$hold = node @vtb acquire $id --conversation-id $chat --agent $client --ttl-ms 60000 --include-snapshot | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the owner before continuing' }
$hold.snapshot.lines
```

核对快照后，沿用该次申请取得的租约和屏幕版本。

```powershell
try {
  $screen = $hold.snapshot
  if ($screen.pid -ne $target.pid -or $screen.control.generation -ne $hold.control.generation) {
    throw 'Session identity or control changed'
  }
  $op = [guid]::NewGuid().ToString()
  $prefix = 'READY_' + $op.Substring(0,8) + '_'
  $marker = $prefix + $target.pid
  $line = "Write-Output ('$prefix' + `$PID)"
  $op
  $hold.lease | node @vtb line $id --conversation-id $chat --lease-stdin --generation $hold.control.generation --expect $screen.revision --operation-id $op --text $line --until $marker --settle-quiet-ms 200
  if ($LASTEXITCODE) {
    node @vtb operation-status $id --conversation-id $chat --operation-id $op
    throw 'Inspect operation status and the current screen'
  }
  node @vtb operation-status $id --conversation-id $chat --operation-id $op
} finally {
  $hold.lease | node @vtb release $id --conversation-id $chat --lease-stdin
}
```

示例先打印操作 UUID，再提交输入。检查 `reason: matched`、以原进程号结尾的标记，以及操作状态 `state: submitted`。完整标记由目标 Shell 拼出，单纯回显命令不会匹配。后续操作若沿用本次观察的屏幕版本，还应检查 `settled`。换成实际业务程序时，应选择能证明该项结果的输出或退出信息。

在函数调用型 Agent 中，模型负责提出意图，宿主代码负责下面的检查。目标、许可的动作和超时都由宿主限定，先走完必要的审批，再调用 VTB。

```text
选定对话 UUID，在每次适用的调用中沿用
发现端点 → 校验实例、身份、授权范围和会话
先读屏 → 确认主机、提示符、控制者和尚未完成的工作
带 includeSnapshot 申请租约 → 在可信进程的内存里保存租约和控制代次
尝试执行
    检查附带的快照或重新读屏 → 确认控制代次和获准执行的上下文
    生成 operationId，发送前保存
    携带 generation 和 expectRevision 提交一次输入
    核对回执及观察结果
    回执丢失时 → 用原 operationId 查询 operation-status
收尾
    只释放自己在同一实例上仍然持有的租约
```

租约默认有效期为 5 分钟，可设置为 1,000 至 3,600,000 毫秒。已有租约期间拒绝重复申请，返回 `AGENT_CONTROL`。多个对话共用客户端时，使用[独立对话 UUID](bridge/INPUT.zh-CN.md#多个对话共用一个客户端)。续期需要租约和当前控制代次。客户端应设置有限的截止时间，并在观察超时之外留出传输时间。

为[共用凭据的 Agent 授权](bridge/ACCESS.zh-CN.md#多个对话共用一份授权)时可加 `--require-conversation`，默认关闭。客户端检查 `access.requireConversation`，从创建会话开始持续传入同一个对话 UUID。漏传时 Broker 返回 `CONVERSATION_REQUIRED`。多对话共用凭据时，客户端仍需正确区分各对话的 UUID。独立控制各对话的访问和撤销需分别授权，并限制每个对话可读取的凭据。

### 通过 MCP 获取命令完成状态

在已获准且空闲的 Bash 提示符下，宿主可以用如下参数调用 `terminal_input`。将会话、对话、租约 UUID 和数值保护条件替换为当前对话及已检查的实时租约快照的对应值，调用前生成并保存新的 `operationId`。

```json
{
  "session": "SESSION_UUID",
  "conversationId": "CHAT_UUID",
  "lease": "CURRENT_LEASE_UUID",
  "generation": 4,
  "expectRevision": 27,
  "operationId": "NEW_OPERATION_UUID",
  "line": "printf 'ok'; printf 'note' >&2",
  "capture": "bash",
  "observe": {"timeoutMs": 30000}
}
```

命令采集要求本机 Broker、精确会话 UUID、当前租约、控制代次及屏幕版本保护。`capture: "ssh-bash"` 适用于该 Broker 的本机 PTY 内已登录的远端 Bash，需要匹配的批处理 SFTP 配置。各 Shell 的限制和可用模式详见[命令回执与引导应答](bridge/CLIENTS.zh-CN.md#命令回执与引导应答)。

结果中的 `state: "completed"`、`exitCode` 或 `succeeded` 描述命令执行状态。`logsComplete` 单独描述两路输出采集的完整性，允许披露时 `logs` 指向本机操作目录。`stdout` 和 `stderr` 是有限长度的预览。预览截断或日志采集失败时，也可能取得退出状态。`operation-status` 返回的 `state` 表示底层输入提交状态。人工接管后应停止进一步写入，待返回的内容字段会被隐藏。如有可用的本机完整文件，应保留这些证据。SSH 采集的远端清理遇到问题时检查 `cleanupPending`。

对已知的交互式提示，可在操作员通过 `vtbtui` 启用后，将采集参数改为 `replies` 并附有序的提示和应答方案。`repliesSent` 表示已提交的应答数，返回的 `stopped` 原因或 `pendingOperationId` 表示继续操作前需要进一步检查。

## 标识符和异常恢复

| 字段 | 用来区分什么 |
| --- | --- |
| `runtimeId` | 运行目录位置。Broker 重启后这个值可能不变。 |
| `brokerInstanceId` | Broker 的一次启动。每次请求都应核对，包括 hello。 |
| `principalId` | 凭据对应的身份。重新授权会得到新的身份。 |
| `session.id` / `session` / `sessionId` | 同一个会话 UUID 在会话记录、方法参数和事件中的字段名。不要只凭名字写入。 |
| `viewId` | 一个窗口、标签页或手动连接的视图。`open.requestId` 用来合并相同的打开请求。 |
| `conversationId` | 每个对话一个 UUID，重连后沿用。在创建、租约操作、快照、等待、输入、回执查询和 Agent 关闭时传入。 |
| `control.generation` | 控制权的代次，与当前租约一起使用。 |
| `revision` / `baseRevision` | 屏幕当前版本和应用增量所需的准确旧版本。 |
| `id` / `operationId` | 一次通信请求和一次逻辑操作。创建会话和输入命令时分别保存操作编号。 |
| `sequence` / `subscriptionId` | 整条连接的事件顺序和该连接上的一次订阅。 |

**输入回执丢失时**，用提交时的身份、对话、实例、会话和操作 UUID 查询 `operation-status`。`queued` 和 `sent` 可能仍在处理中。`submitted` 表示后端已接收输入。`cancelled` 和 `rejected` 表示未提交。`unknown` 需要另查证据。不要自动重发。每个会话最多保留 4,096 条显式输入记录，操作结束后保留 5 分钟。

**创建会话前**，检查[协议能力](bridge/PROTOCOL.zh-CN.md#协议-3-特性发现)，生成并保存新的 `operationId`。支持 `create.once` 时，同一身份在同一 Broker 实例上按原参数重试会返回原会话，修改参数（包括对话 ID）会收到 `OPERATION_CONFLICT`。会话被清除或淘汰后的 5 分钟内，同一操作也不会再次启动进程。实例改变、记录过期或结果不明时，先检查会话列表和实际任务。[创建去重的边界](bridge/INPUT.zh-CN.md#每次创建只启动一个终端)

## 从公开协议接入

完成[本地 CLI 配置](AGENT-INTEGRATION.zh-CN.md#b-通过本地命令接入)后，在仓库根目录运行现有的标准库参考客户端。它使用分配好的环境启动本地转发器。Agent 身份可以缩小到只读权限。

```powershell
$env:VTB_CLI_PATH = $info.cliPath
node "--env-file=$envFile" .\bridge\examples\client.mjs list
node "--env-file=$envFile" .\bridge\examples\client.mjs screen $id
```

[client.mjs](../bridge/examples/client.mjs) 还演示了 `watch`、`key`、`audit` 和 `recording`。`key` 示例未传 `conversationId`，需要未启用 `--require-conversation` 的独立测试授权。示例里的 `watch` 收到一次更新或遇到隐私边界就结束。长期运行的程序需要持续读取事件。

以下是发给 **relay** 的三条独立请求，UUID 使用占位符。先换成已核实的实例 ID。每一步都要等到回复、核对内容，再发下一条。会话 ID 从列表中选择。如果宿主有权限配置，必须如实传递。

```jsonl
{"id":1,"method":"hello","params":{"minProtocol":3,"maxProtocol":3,"role":"observer","requireCapabilities":["list","snapshot"]},"brokerInstanceId":"<verified-instance-uuid>"}
{"id":2,"method":"list","params":{"status":"active"},"brokerInstanceId":"<verified-instance-uuid>"}
{"id":3,"method":"snapshot","params":{"session":"<selected-session-uuid>","structured":true},"brokerInstanceId":"<verified-instance-uuid>"}
```

转发器的 hello **不带** `token` 和 `principalId`，它会使用已分配的文件在本地认证。**直接**连接命名管道或套接字时，hello 则必须从受保护的凭据中取得这两个字段。不要把握手中的敏感数据写入日志。[SSH 转发](bridge/REMOTE.zh-CN.md)使用目标端的委派身份。VTB 没有内置 HTTP 网关。

- 每行一个 UTF-8 JSON 对象，以 LF 结束。直连 Broker 要在 3 秒内完成握手，stdio 转发器的外层握手时限是 12 秒。单帧最多 8 MiB，包含 LF。最多允许 64 个在途请求，使用互不重复的正整数 ID。
- 按 ID 匹配回复。请求可能乱序返回，回复间也可能穿插事件。先核对实例、会话和整条连接的事件序号，再按订阅筛选。
- 在仓库根目录运行 `node bridge/src/schema.js` 导出协议定义。使用 `$defs` 下的 `request.<method>`、`success.<method>`、`error` 和 `event` 校验消息。使用可选字段前核实能力，未知字段会被拒绝。

## 屏幕同步

1. 先获取完整快照，按实例和会话分别保存状态。订阅属于当前连接，每条连接最多订阅八个不同会话。
2. 确认身份一致，且当前缓存版本等于 `baseRevision`，再应用增量。先按 `scrollUp` 上移，随后替换指定行的文字和单元格。即使没有行变化，也要刷新光标、模式、状态和控制权。
3. `terminal_events` 是有时间上限的一次等待，可能返回 `current`、`event` 或 `timeout`。单纯的控制权事件可能不带画面。长连接需要持续消费事件，并在原连接取消订阅。
4. 事件序号断档、尺寸变化、切换缓冲区、基线丢失或重连时，接收新的全量画面，或省略 `since` 主动请求全量快照。收到私密状态变化事件后立即作废缓存，等允许披露后再读。
5. 适配器的限时订阅同时传入 `since` 与最近一次 `generation`。`timeout` 响应包含当前版本。控制权事件可能只更新代次。输入观察及 wait 的完整画面可能省略 `incremental`，仅当明确返回 `incremental: true` 时应用增量。
6. 精简模式按[客户端格式说明](bridge/CLIENTS.zh-CN.md#缩短-agent-收到的响应)展开 `lineBlocks`、`historyBlocks` 和特殊样式。需要原始网格时，可在支持此选项的精简 MCP 工具中传 `compact: false`。

屏幕版本、输出字节位置和审计分页游标分别计数。读取输出缓冲时检查 `gap`，用返回的 `next` 更新 `after`。不要混用这三类数值。

## 按现象排查

| 现象 | 先查什么 |
| --- | --- |
| 没有工具或 JSON 解析失败 | 核对程序路径、参数分隔、stdio 传输和标准输出是否干净。`mcp` 与 `relay` 使用不同协议。 |
| 只看到 10 个工具 | 当前为 MCP 只读模式。写入还需要宿主授权、Agent 凭据和 `--allow-write`。 |
| 列表为空或 `FORBIDDEN` | 检查凭据路径、身份、会话范围和可见视图。 |
| `AUTHENTICATION_FAILED` / `STALE_INSTANCE` | 停止输入，核实端点和实例，由操作者处理凭据。 |
| `CONVERSATION_REQUIRED` | 传入本对话的 UUID，包括申请租约前的快照。 |
| `HUMAN_CONTROL` / `AGENT_CONTROL` / `LEASE_REVOKED` | 查看持有者。等对方交还，再申请租约。 |
| `SCREEN_REQUIRED` / `SCREEN_CHANGED` | 获取新的授权快照，重新判断输入是否仍然合适。 |
| `PRIVATE_SESSION` / `PRIVATE_RESIDUE` | 作废缓存，等待私密模式确认结束。 |
| `OUTPUT_DISABLED` / `OUTPUT_GAP` | 检查创建时是否开启 `captureOutput` 以及最早可读位置。明确报告丢失部分。 |
| `CAPTURE_UNAVAILABLE` / `CAPTURE_TRANSFER_FAILED` | 核对本机 Broker、Shell 类型、所需工具和获准的 SFTP 目标。存在部分回执时检查 `logsComplete` 及 `cleanupPending`。 |
| `GUIDED_DISABLED` / `PRIVATE_INPUT_REQUIRED` / `SESSION_NOT_READY` | 检查会话的操作员开关、当前公开提示、普通缓冲区和租约。遇到意外提示应先检查再继续输入，敏感提示使用人工私密视图。 |
| `OPERATION_CONFLICT` | 检查原操作和本机采集文件，参数变化或重复辅助输入时先核实原结果，再决定后续操作。 |
| `TAKEOVER_REQUIRED` / `INVALID_TAKEOVER` | Agent 持有租约时先按 `Ctrl+] t`。配置值只接受 `0` 或 `1`。 |
| `RESTRICTED_PROFILE` | 遵守宿主限制。不要在适配器中修改权限配置。 |

## 接入验收清单

- [ ] 验证真实宿主在预期的机器上启动了适配器。记录宿主版本、系统、Node、VTB 版本、传输方式和工具数量。
- [ ] 验证两份独立授权、越权拒绝和只读旁观不改变控制权。
- [ ] 确认同一个 PTY 的进程号和环境在交接、关闭视图和适配器重连后仍保留。
- [ ] 验证默认接管和手动接管、旧租约拒绝、回执丢失、全量重同步，并用合成数据验证私密输入。
- [ ] 若提供辅助输入，独立核对命令完成状态和日志完整性，验证预览被截断、采集回执丢失及人工接管后的行为。验证引导应答遇到未知提示时会停止。
- [ ] 只关闭临时测试会话，确认其他会话继续运行。记录不支持的功能和未验证的平台。

在源码的 `bridge/` 目录里，用 `npm run` 分别执行 `test:protocol`、`test:access`、`test:lease`、`test:screen`、`test:adapters`、`test:compact` 和 `test:reference`。桌面空闲时再运行 `npm run test:windows`，它会实际打开窗口和标签页。自动化测试之外，还要在目标 Agent 软件里验证实际调用。
