# 本地身份与授权

[English](ACCESS.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

每份凭据在签发它的 Broker 实例存续期间验证一个主体（principal）。显示名可以相同。Broker、查看器和适配器应使用相互匹配的协议 3 版本。Broker 在每次[协议](PROTOCOL.zh-CN.md)操作时检查主体、有效权限和目标 ID，负责 PTY、屏幕解析和输入仲裁。Windows 将原生句柄隔离在 [Broker 子进程](PTY.zh-CN.md)内。客户端共享这一个 PTY。

## 操作员如何授权

用获准的本地系统账户启动 Broker。在本地操作员终端保持 `VTB_SSH_HOST` 和 `VTB_CREDENTIAL_FILE` 未设置。此时 CLI 默认使用私有 `operator.json` 凭据，拥有完整的本地操作员权限。每个客户端应单独授权。发现文件 `broker.json` 记录端点、PID、协议、运行目录 ID 和 Broker 实例 ID。协议 1 或 2 的客户端需按[升级流程](BROKER.zh-CN.md#容量与升级)迁移。

以下 PowerShell 示例使用已安装的 `vt-bridge` 命令。在源码 `bridge/` 目录或已安装的软件包根目录下，可用 `node src/cli.js` 调用同一 CLI。先选中共享的私有运行目录，再按 UUID 选择已获准的会话。

```powershell
vt-bridge list --status active
$sessionId = Read-Host 'Verified session UUID'
$reader = vt-bridge grant --role observer --name review --session $sessionId | ConvertFrom-Json
$writer = vt-bridge grant --role agent --name review --session $sessionId --allow read --allow lease --allow input | ConvertFrom-Json
$directory = (vt-bridge info | ConvertFrom-Json).runtimeDirectory
$readerFile = Join-Path $directory "client-$($reader.principalId).json"
$writerFile = Join-Path $directory "client-$($writer.principalId).json"
```

上例的写入授权支持基本读屏和输入。获准的工作流程需要回滚历史、合流输出或命令双流日志时，签发授权时一并加入 `--allow history`。

通过获准的本地渠道只交付分配给该客户端的私有文件。客户端要选择同一 `VTB_RUNTIME_DIR`，并将 `VTB_CREDENTIAL_FILE` 设为凭据的绝对路径，例如 `$readerFile`。不要把密钥放进命令参数、工具调用、日志或源码库。每个普通凭据文件含主体 UUID 和一段用十六进制编码的 32 字节随机持有者密钥。副本也须同等保护。用操作系统权限或沙箱限制客户端读取其他凭据。

在客户端通过 `vt-bridge info` 或 `terminal_info` 检查 `access.principalId`、角色、有效权限和范围。新建连接时读取所选凭据。MCP 最多复用八路已认证的连接，每路同时服务一次调用。明确指定的文件缺失或无效时，新连接会失败。离线的 Broker 由本地操作员启动。

MCP 默认请求 observer 角色。使用 `mcp --allow-write` 才会请求 agent 角色并提供写工具。Broker 根据凭据核对所请求的角色，取凭据权限和角色允许权限的交集。受限的权限配置也可能导致连接被拒绝。

在操作员终端按 UUID 轮换或撤销凭据。

```powershell
vt-bridge rotate $reader.principalId
vt-bridge revoke $writer.principalId
```

轮换保留 ID 和范围，原子替换文件并断开使用旧凭据的连接。轮换后要重新分发私有副本。撤销会断开连接、使凭据失效并移除签发文件。要更改范围，先撤销再重新授权。两种操作都会使相关租约失效。现有 PTY 和已经提交的输入可以继续运行。为其他写入者分配控制权前，按获准流程进行人工交接。

正常关闭会清除已签发凭据。崩溃后旧凭据无法登录新实例。私有 `broker.owner` 把已签发的文件名与主体 ID 关联，供[按实例清理](BROKER.zh-CN.md)使用。重启后需重新签发普通授权。[本地托管绑定](BINDINGS.zh-CN.md)会按原策略在启动时签发新主体和凭据。实时生命周期事件需要 `read` 权限，会话和视图的可见范围与清单一致。

## 多个对话共用一份授权

多个对话共用一个客户端时，操作员可以给有 `lease` 或 `create` 权限的 agent 授权加上 `--require-conversation`，强制[每个对话提供独立 UUID](INPUT.zh-CN.md#多个对话共用一个客户端)。使用同时支持 `grant.requireConversation` 和 `create.conversationId` 的匹配版本。下例只允许读取一个已有会话、申请租约和输入。

```powershell
$writer = vt-bridge grant --name shared --role agent --require-conversation --session $sessionId --allow read --allow lease --allow input | ConvertFrom-Json
```

从委派客户端的 `info` 核对 `access.requireConversation`。启用后，agent 调用 `create`、`acquire`、`snapshot`、`wait`、`input`、`renew`、`operation-status`、`release` 和 `close` 都必须带 UUID。遗漏会返回 `CONVERSATION_REQUIRED`。observer 仍可在授权范围内读取，但它的读取不能替写入方确认交接。清单、视图管理和日志等权限沿用各自的授权范围。

该选项默认关闭，不改变现有授权。凭据轮换和托管重签都会保留此设置。启用后，Broker、客户端和 SSH 中继都需支持它。共用凭据的调用者有相同的数据访问范围，知道某个 UUID 的人也能提交它。要分别控制访问范围、保密性和撤销权限，请独立授权并隔离各自的凭据文件。

## 授权规则

`--allow` 可重复使用。普通授权省略时只有 `read`，指定后需列出全部所需权限。托管授权必须明确提供 `--allow`。范围默认为空。可以多次指定 `--session UUID`、`--view UUID`，也可以显式选用 `--all-sessions` 或 `--all-views`。要看见一个视图，需能访问其会话，且拥有该视图或得到相应视图授权。创建新 PTY 后，创建者自动获得该会话的访问范围。关闭 PTY 会结束所有视图，单独关闭视图会保留 PTY。

| 角色 | 可授予的权限 |
| --- | --- |
| observer | read, history, attach, audit, recording |
| human | read, history, attach, human-input, private-input, resize |
| agent | read, history, create, secret-use, lease, input, open, focus, close-view, close-others, close, forget, audit, recording |
| control | 以上全部权限及 manage、secret、stop。仅限本地操作员。 |

- 通过认证后都可查看各自范围内的清单和发现信息。可选的公开创建标签需要 `read` 以及显式的 `list --creation-context` 或对应 MCP 请求。返回的 `createdBy` 记录创建者身份，当前控制权需另外核实。`history`、`attach`、`input`、`open` 都依赖 `read`。诊断日志限本地操作员访问。[审计日志与录像](AUDIT.zh-CN.md)都默认关闭。元数据读取需要 `audit` 和 `read`，导出录像还需 `history` 和 `recording`。创建时启用 `captureOutput` 或读取其合流输出需要 `history`。本地适配器的[命令双流日志](CLIENTS.zh-CN.md#命令回执与引导应答)也需要 `history` 及正常的输入授权。完整日志文件受本地文件系统权限约束。
- `attach` 可用于旁观。`human-input` 和 `resize` 都依赖 `attach`，仅首个符合条件的查看器能更改共享 PTY 的尺寸。`private-input` 依赖 `human-input`，仅授予需要控制[私密交互](SECRETS.zh-CN.md)的人员。
- `open` 可在本机启动交互式 Windows Terminal。操作员桌面的查看器会绑定待连接的视图。发起方拥有视图记录，但无法借此模拟人工输入。开标签页前需能看见宿主视图和它的会话。创建时自动打开视图（包括配置 `VTB_AUTO_ATTACH=1` 的情况）需要 `create` 和 `open`，返回值会分别报告 PTY 与视图结果。`close-others` 依赖 `close-view`。Broker 会保护当下由人员控制且仍连接的视图，拒绝委派客户端关闭它。等待对方明确交还或主动分离。
- `secret-use` 依赖 `create`。为特定接收方登记一次性值时，指定主体 ID，并绑定变量名或创建操作 UUID。未指定 `--for` 时，仅操作员身份可用，包括启用写入的操作员 MCP 适配器。子程序可能回显输入或输出环境变量。仅向可信程序提供秘密。参见[作用域、状态与过期](SECRETS.zh-CN.md)。
- Agent 的租约绑定主体 ID。委派客户端使用操作员指定的显示名，本地操作员的别名仍受 `--agent` 协调检查约束。委派 Agent 关闭运行中的 PTY 需要精确会话 ID、当前租约、`close` 权限和显式确认。CLI 用管道把租约传给 `vt-bridge close SESSION_ID --confirm --stdin`，共享授权还需带上规定的对话 UUID。一般的控制权移交使用[交接流程](INPUT.zh-CN.md)或分离视图。

## 操作系统边界与验证

在可信父目录下使用专属的私有运行目录。Windows 会为新空目录设置受保护、可继承且只允许当前用户访问的规则。Windows PowerShell 检查目录、私有文件和命名管道的所有权与访问规则。Broker 在发布凭据前锁定管道权限，拒绝此时之前连接的客户端。管道允许当前用户并显式拒绝网络登录。本地连接会启动检查程序，有一定进程启动开销。检查程序不可用或 ACL 不安全时拒绝访问。从旧的非私有目录迁移时应使用新的私有目录。参见 [Microsoft 命名管道访问规则](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights)。

在 Unix 上，Broker 创建权限为 0700 的目录、0600 的文件，并将套接字设为 0600。检查要求所有者是当前 UID，组和其他用户没有权限。运行路径不允许符号链接，私有文件不允许多个硬链接。

这些授权用于协调同一系统用户下的客户端。拥有该用户全部权限的进程可能读取其他凭据或操作员文件。VTB 无法从客户端声明的配置档确认实际沙箱。仍需操作系统限制、工具策略和操作员批准，尤其是授予程序创建和输入权限时。已知受限的 Codex 配置档会被拒绝。终端输出始终按不可信数据处理。

在源码的 `bridge/` 目录下执行 `npm run test:access`，使用合成主体和真实 PTY 验证直接 IPC、CLI 和 stdio MCP，覆盖轮换和信息披露检查。测试会核对本平台权限，拒绝故意设为非私有的测试文件。Windows 检查实际目录、凭据文件和命名管道 ACL。Unix 结果需在 Unix 主机上单独验证。
