# 在 Google Antigravity 中使用 VTB

[English](README.md) · **简体中文** · [项目首页](../README.zh-CN.md) · [终端操作指南](../bridge/README.zh-CN.md) · [接入其他 Agent](../AGENT-INTEGRATION.zh-CN.md) · [工作原理](../HOW-IT-WORKS.zh-CN.md) · [Skill 中文译文](SKILL.zh-CN.md)

Antigravity 通过标准输入和输出启动本地 MCP 适配器。适配器和你打开的窗口、其他获授权的客户端连接同一个 Broker。给 Antigravity 单独分配一个凭据，就可以先用**已有的 PowerShell 会话**验证读屏和交接。

## 1. 生成 MCP 配置

先按[首页的 Windows 演示](../README.zh-CN.md#在-windows-11-上试一次)操作到交还控制权这一步，保留演示窗口。在**最初的 PowerShell 窗口**里执行下面这段命令。当前目录为仓库根目录，沿用已有的 `$cli`、`$session` 和 `$info`。

运行程序和 Skill 应取自同一开发版仓库。多个对话共用写入身份时，创建、申请租约、读屏、等待、输入、续租、查询输入操作、释放和关闭都要传各自的 [`conversationId`](../bridge/INPUT.zh-CN.md#多个对话共用一个客户端)。同一对话跨调用和重连保持不变。进程级统一值无法区分对话。

使用 0.5.0-dev.0 时，可以在运行示例前给下面的 **agent** 授权加上 [`--require-conversation`](../bridge/ACCESS.zh-CN.md#多个对话共用一份授权)。该选项默认关闭。用 `terminal_info` 检查 `access.requireConversation`。开启后漏传 UUID 会返回 `CONVERSATION_REQUIRED`。需要分别控制访问和撤销时，每个客户端独立授权。

```powershell
$clientName = 'antigravity'
$grant = node $cli grant --role agent --name $clientName --session $session.id --allow read --allow lease --allow input | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Grant failed' }
$credential = Join-Path $info.runtimeDirectory "client-$($grant.principalId).json"
$entry = @{
  command = $info.nodePath
  args = @($info.cliPath, 'mcp', '--compact', '--allow-write', '--agent', $clientName)
  env = @{
    VTB_RUNTIME_DIR = $info.runtimeDirectory
    VTB_CREDENTIAL_FILE = $credential
    VTB_BROKER_INSTANCE_ID = $info.brokerInstanceId
    VTB_AUTO_TAKEOVER = '1'
  }
}
@{ mcpServers = @{ 'visible-terminal-bridge' = $entry } } | ConvertTo-Json -Depth 6
```

输出的 JSON 已经填好了本机 Node 和 CLI 的路径、Broker 实例 ID 和凭据**文件路径**。凭据内容仍保存在私有文件里。这个授权只允许 Antigravity 在演示会话里读屏、申请租约和输入，不能新建或关闭会话。若希望进一步精简高频 `snapshot`/`input` 响应中的静态元信息和多余 `snapshot` 包装，可将 `'--compact'` 替换为 `'--compact=lean'`（或 `'--lean'`），需要原始完整 JSON 时在支持的工具上传 `compact: false`。MCP 适配器会在多次调用间复用一条持久 Broker 连接，并在初始化时提供精简 `instructions`。

如果只需要旁观，请在**执行前**把 `--role agent` 改为 `--role observer`，授权参数省略 `--require-conversation`，只保留 `--allow read`，并从 `args` 中移除 `'--allow-write',`。[通用示例](mcp_config.example.json)展示了命令格式，使用委派身份时请保留刚才生成的 `env` 设置。

## 2. 添加 MCP 服务

1. 备份 `~/.gemini/config/mcp_config.json`。Windows 上对应 `%USERPROFILE%\.gemini\config\mcp_config.json`。
2. 如果是新文件，粘贴完整 JSON。已有配置时，**只把 `visible-terminal-bridge` 这一项**合并到原来的 `mcpServers` 对象中，保留其他服务。
3. 在 Antigravity 的 MCP 设置里重新加载服务，或重启应用。使用 Antigravity CLI 时，可通过 `/mcp` 查看服务状态。

默认提供 **10 个只读工具**。加上 `--allow-write` 后共 **20 个工具**。即使列表中能看到工具，权限不足时仍会返回 `FORBIDDEN`。Broker 会按实际授权检查每次调用。[工具速查](../bridge/README.zh-CN.md#mcp-工具速查)

## 3. 安装可选 Skill

[Skill](../../antigravity/visible-terminal-bridge/SKILL.md) 会告诉 Antigravity 怎样核对目标、申请租约、等待输出和交还控制权。首次全局安装时，在**源码仓库根目录**执行以下命令。

```powershell
$dest = Join-Path $HOME '.gemini\config\skills\visible-terminal-bridge'
if (Test-Path $dest) { throw 'Skill already exists. Review local settings before updating.' }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path .\antigravity\visible-terminal-bridge\* -Destination $dest -Recurse
Test-Path (Join-Path $dest 'SKILL.md')
```

如果只想在某个项目里使用，把同一文件夹放到 `<workspace>/.agents/skills/`。想让 Antigravity 执行获授权的交互式 SSH 任务时优先使用 VTB，可以把[示例规则](visible-terminal-bridge.example.zh-CN.md)中的段落复制到 `~/.gemini/config/rules/` 下的规则文件里。

## 4. 验证接入

只读模式下，只请它查看会话列表和屏幕。使用写入配置时，可以直接把下面这段话发给 Antigravity。

> 调用 `terminal_info`，再用 `terminal_list` 筛选 `status: active`。告诉我版本、Broker 实例 ID、授权名称和演示会话的 ID。为本对话保留一个 UUID，在读屏、租约、输入和回执调用中作为 `conversationId` 传入。读取 `demo` 的屏幕。如果终端空闲，且 PowerShell 提示符后没有未提交的内容，就申请租约，重新读屏，打印 `$PID`，确认输出后释放租约。保留会话。

把结果和最初的 PowerShell 窗口对照。

| 检查项 | 预期结果 |
| --- | --- |
| `health.status` 和 `access.displayName` | 分别为 `ready` 和 `antigravity` |
| `brokerInstanceId` | 与 `$info.brokerInstanceId` 一致 |
| 会话 UUID 和打印的进程号 | 分别与 `$session.id`、`$session.pid` 一致 |
| `compact` 和 `writeEnabled` | 使用上面的写入配置时，分别为真值（`true` 或 `'lean'`）和 `true` |

持有租约时，底栏显示 `AGENT antigravity`。直接输入就能接管，按 `Ctrl+] g` 交还。若希望 Agent 控制时必须先按 `Ctrl+] t`，在打开视图的客户端环境里把 `VTB_AUTO_TAKEOVER` 改成 `"0"`。重新加载适配器后再开新视图，原窗口的设置不会自动变化。

## 常见问题

- **找不到服务或工具数量不对**。检查 JSON 格式、绝对路径和实际加载的版本。确认工具列表含 `terminal_output`。0.5.0-dev.0 写入模式还应检查 `terminal_create` 是否接受 `conversationId` 和 `operationId`。
- **会话列表为空**。核对 Broker 实例和会话授权。即使能看到会话，也可能没有权限查看别人打开的窗口。
- **想让 Agent 开窗口或管理会话**。按需要重新签发凭据。创建会话、打开视图和关闭会话分别需要不同权限。[查看授权规则](../bridge/ACCESS.zh-CN.md#授权规则)
- **Broker 已重启**。旧凭据和实例 ID 会失效。选定当前会话，重新生成配置并加载。如果宿主会回收后台进程，在独立的操作者终端运行 `node $cli start --foreground`，并保持窗口开启。

需要取消接入时，先确认 `$grant` 指向 Antigravity，在操作者窗口执行 `node $cli revoke $grant.principalId`，再只移除这个服务的配置。撤销权限不会关闭底层 Shell。
