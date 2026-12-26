# 连接 CLI 或 MCP 客户端

[English](CLIENTS.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

使用已安装的 `vt-bridge` 命令，或在包根目录执行 `node src/cli.js`。各次操作都选用同一运行目录、指定的[授权](ACCESS.zh-CN.md)和获准的权限。每个逻辑客户端应使用专属凭据。通过主体 ID 核对身份，显示名可能重复。默认本地操作员权限很高。CLI 命令通常使用新连接。MCP 进程按需创建并复用最多八个已认证的 IPC 或 SSH 连接，每个连接由一次调用独占。更多并发调用等待空闲连接。取消只会关闭对应的连接及待处理的等待或订阅。已关闭或被撤权的连接需要在下一次调用时重新认证。回复丢失后检查会话与操作状态，适配器不会自动重放已提交的请求。

## 多个对话共用一个客户端

共享应用中的每个对话都要有独立且稳定的[对话 UUID](INPUT.zh-CN.md#多个对话共用一个客户端)。通过 `access.requireConversation` 检查[共享 Agent 策略](ACCESS.zh-CN.md#多个对话共用一份授权)。在 0.4.0，操作员可选用 `--require-conversation`。受此限制的 Agent 调用若缺少 ID，会返回 `CONVERSATION_REQUIRED`。

支持 `create.conversationId` 时，创建也要提供该 ID。之后涉及租约、交接读取、写入和回执的操作沿用同一 ID。发送输入前保存最初取得的租约，第二次申请无法取回它。本地操作员可用[托管绑定](BINDINGS.zh-CN.md)在启动时按已批准的策略重签授权。[Windows 恢复](RECOVERY.zh-CN.md)另行启用，适用于符合条件且仍存活的 PTY。两者都不允许自动重放输入。

## 选定一个会话

1. 调用 `info` 或 `terminal_info`，核对本地或 [SSH 端点](REMOTE.zh-CN.md)、`runtimeId`、`health.status`、`brokerInstanceId`、有效 `access` 和公布的方法。将 `VTB_BROKER_INSTANCE_ID` 设为核实后的 UUID。在线 `transport` 为 `local` 或 `ssh`，只描述本次通过认证的连接。SSH 端点返回 `sshHost` 和目标主机上的路径。这只能确认中继连接。shell 也可能自行运行 SSH 客户端，Broker 无法可靠判断其登录或远程任务状态。各目标需单独核对。本地工具只能用本地路径。
2. 用 `list --status active` 查看会话，再按精确 UUID 取快照。输入前核对机器身份、占用情况、提示符或 TUI 以及控制权。只读视图只供观察。`attach` 在当前交互终端运行，`open` 或 `terminal_attach` 请求桌面视图。
3. 以目标主体申请租约，每次取得后重新读取画面，提交时带上当前代次。在仍获准的前提下于到期前续租。提交成功仅确认本地输入，远程退出码需另查。人接管后立即停止写入，等对方明确交还后再申请新租约。保留未完成的输入。

创建 PTY 时可通过 `new --target LABEL --remote-task LABEL`，或在 MCP `terminal_create` 中设置 `creationContext: {target, remoteTask}`，附带可选的公开标签。用 `list --creation-context` 或带 `creationContext: true` 的 MCP `terminal_list` 查看。标签代表创建时的声明，实际目标和当前任务仍须在输入前核实。

以下 PowerShell 示例用于已获准且空闲的本地 PowerShell 会话。将 `$id` 设为已核实的会话 UUID。每个对话只生成一次 `$chat`，以后调用继续使用。租约值保存在内存中。

```powershell
$chat = [guid]::NewGuid().ToString()
$held = vt-bridge acquire $id --agent review --conversation-id $chat --ttl-ms 60000 | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not acquire input' }
$screen = vt-bridge read $id --conversation-id $chat --structured | ConvertFrom-Json
if ($LASTEXITCODE -or $held.control.generation -ne $screen.control.generation) { throw 'Read control again' }
$gen = $held.control.generation
$op = [guid]::NewGuid().ToString()
$held.lease | vt-bridge line $id --conversation-id $chat --lease-stdin --generation $gen --operation-id $op --expect $screen.revision --text "Write-Output ('VTB_'+'READY')" --until VTB_READY
vt-bridge operation-status $id --conversation-id $chat --operation-id $op
$held.lease | vt-bridge renew $id --conversation-id $chat --generation $gen --lease-stdin
$held.lease | vt-bridge release $id --conversation-id $chat --lease-stdin
```

每次输入**之前**生成操作 UUID。若回复丢失，在锁定的实例和会话中查询同一 ID。已提交时检查实际结果，结果未知时核对独立证据。不要自动重发。遇到旧实例或已撤销的租约时，重新核对实际目标。CLI 为兼容保留了 `--lease` 语法。用 `--lease-stdin` 通过管道传入，避免租约出现在命令参数中。一次调用只有一个 stdin 来源。

启动新终端前另存一个操作 UUID。使用 `new --operation-id UUID --conversation-id UUID`，或在 `terminal_create` 中传 `operationId` 和 `conversationId`。回复丢失后，先检查清单。只在原实例的[创建去重窗口](INPUT.zh-CN.md#每次创建只启动一个终端)内重试参数完全相同的创建请求。`operation-status` 只查询输入回执。

## 限时和分页读取

| CLI | MCP | 行为 |
| --- | --- | --- |
| `read ID --structured [--since REV]` | `terminal_snapshot` 带 `structured: true` | 网格、光标和状态。收到完整快照时替换基线。 |
| `events ID [--since REV] [--generation N] [--timeout MS]` | `terminal_events` | 首次调用或状态已变时返回当前结构化快照，否则等一个事件。默认 10 秒，最长 300 秒。 |
| `output ID [--after N] [--limit N]` | `terminal_output` | 分页读取已开启采集的会话中 16 MiB 环形缓冲区。检查 `gap`，再以 `next` 作为 `after`。 |
| `operation-status ID --operation-id UUID` | `terminal_operation_status` | 查询自己的提交状态，包括结果未知的情况。 |
| `secret-status --stdin` | `terminal_secret_status` | 只查询获准引用的状态和期限。 |
| `logs ID [--after N] [--limit N]` | `terminal_logs` | 读取获准的审计元数据。下一页的 after 游标取 page.next。 |
| `logs ID --recording [--jsonl]` | `terminal_replay` | 读取获准的录像页。JSONL 模式下 stdout 只含记录，stderr 提供分页元数据。检查 gap 和 more。 |

持续查看使用长连接协议订阅。Agent 的单次限时观察使用一个专属订阅。MCP 在复用连接前解除对应订阅，取消或无法确认订阅解除结果时关闭连接。超时不改变会话。遇到状态缺失、只有控制变化的事件或基线丢失时，重新读取获准的快照。不要从此前的更新推测私密画面。

按操作员批准的私密流程处理秘密。只有本地操作员可以用 `secret --stdin` 登记值。按需使用 `--for`、`--env-name`、`--operation-id` 和 `--ttl-ms` 限定用途。接收方为其他主体时，应提供环境变量名或创建操作 UUID。将名称到引用的 JSON 映射传给 `new --env-refs-stdin --operation-id UUID`，或使用 MCP 的 `envRefs`。可信本地操作员可用管道将引用传给 `revoke-secret --stdin`。不要把明文放在输入行、工具参数、会话记录或报告里。

## 缩短 Agent 收到的响应

使用 `vt-bridge --compact read UUID --since REV`，或以 `vt-bridge mcp --compact` 启动适配器。CLI 的开关放在命令之前。默认保留原有结果格式。MCP 开启紧凑模式后，支持 `compact: false` 的工具可以按次取回原始结果。供机器回放时继续用 `logs --jsonl`。查看器、PTY、授权和磁盘上的审计格式均不变。

- 用 `since`、`wait --after` 或带 `--expect` 及一次观察的写入复用最后一个准确版本。空闲终端优先用 `events` 加上次控制代次和超时来等变化，减少轮询。与 Broker 协商[实时增量](PROTOCOL.zh-CN.md#可选的实时增量)。先应用 `scrollUp` 再改行。收到完整响应时替换基线。完整等待和输入观察可能省略 `incremental`。
- `lineBlocks` 和 `historyBlocks` 可以代替行和历史。字符串展开成一行，`{repeat,text}` 精确重复，`{prefix,values,suffix}` 按 values 顺序每个值生成一行。原样拼接前缀、值和后缀。可见屏幕用空字符串补齐到 `size.rows`，历史不补行。保留真实尾随空格。
- 结构化 `layout` 按从零开始的行号记录特例。默认每列一个 Unicode 码点，行末为空单元格。`spans` 从 `col` 开始，覆盖 `count` 个字形，使用指定宽度（默认 1）、颜色和样式。`joined` 的每对值为单个字形的列号和码点数。`empty` 的每对值为用空格表示的行内空白单元格的列号和宽度。遵循 `wrapped` 和逐行 `cols`。有变化的行整体替换旧行及其布局。
- 缺失的终端模式为 false，鼠标跟踪为 `none`。省略的可选控制者字段、退出时间及结果为 null。缺失的控制标记为 false。只从匹配的增量基线继承名称、程序和创建时间。事件先合并 `info` 再应用快照。审计页对每条记录先应用 `common`，再应用记录自己的字段。
- 高速 SOL 类日志可用[分页输出或连续导出](OUTPUT.zh-CN.md)。只有显式导出才会写入本地采集文件。

已装 Python 和 tiktoken 时，运行 `npm run test:compact -- --measure` 可复现大小对比。普通测试和运行都不需要这两项。统计对象为面向模型的合成结果文本和序列化工具定义。实际计费取决于宿主和分词器。

## MCP stdio

```json
{
  "command": "node",
  "args": ["/path/to/bridge/src/cli.js", "mcp"],
  "env": {
    "VTB_RUNTIME_DIR": "/path/to/private/runtime",
    "VTB_CREDENTIAL_FILE": "/path/to/private/assigned-file.json"
  }
}
```

仅为获准写入的客户端配置 `--allow-write` 和 `--agent <label>`。[工具表](README.zh-CN.md#mcp-工具速查)列出默认的十个工具和可选的十个写工具。除读取外，写入模式可创建会话、打开、聚焦和分离视图、申请和续租、输入、释放、关闭及忘记会话。打开桌面视图需要受支持的终端宿主。使用前先检查可用方法和授权限制。关闭、忘记、查询操作和读取日志使用精确 UUID。关闭运行中会话还需要当前租约、确认和用户授权。宿主控制台的后备方案有独立状态，不能用来绕过拒绝。

### RPC 延迟测量

在 `bridge` 包目录运行下列隔离合成基准。使用未改动的 Protocol 3 检出目录作为对照组。

```sh
node scripts/bench-mcp.js --baseline-cli=/path/to/baseline/bridge/src/cli.js
```

基准让实际 MCP stdio 适配器连接同一个临时 Broker，测量进程初始化及首次调用、连接预热后的列表与完整/增量快照、首次及预热后的十路并发读取，以及申请租约、读屏、发送输入并观察、释放租约的工作流。不提供 `--baseline-cli` 时仅测当前适配器。`--iterations`、`--cold` 和 `--batches` 分别设置顺序、冷启动和并发/工作流样本数。首次调用依然包含认证和连接建立耗时。
