# 在 Codex 中使用 VTB

[English](README.md) · **简体中文** · [项目首页](../README.zh-CN.md) · [终端操作指南](../bridge/README.zh-CN.md) · [接入其他 Agent](../AGENT-INTEGRATION.zh-CN.md) · [工作原理](../HOW-IT-WORKS.zh-CN.md) · [Skill 中文译文](SKILL.zh-CN.md)

[Codex Skill](../../codex/SKILL.md) 会告诉 Codex 怎样接入你看得见的终端。关闭查看窗口后，Broker 仍会保留运行中的 shell。Codex 可以直接调用 CLI，无需额外配置 MCP。

## 1. 准备共享终端

先按[首页的 Windows 演示](../README.zh-CN.md#在-windows-11-上试一次)操作到交还控制权这一步，保留演示会话。下面的命令都在**最初的 PowerShell 窗口**里执行，当前目录为仓库根目录。这个窗口里已经有 `$cli`、`$session` 和 `$info`。

0.3.1 RC.1 的 Skill 文件在 `dev` 源码中，0.3.0 稳定版的 Skill 在对应的[源码 ZIP](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.3.0) 中。npm 安装包只提供桥接程序和相关资料。下面的示例使用支持 `--env-file` 的 Node.js 24 或 26。

## 2. 安装 Skill

首次安装时，把 `codex/` **里面的内容**复制到 Skill 目录。最终路径应为 `skills/codex-visible-terminal/SKILL.md`，旁边还要有 `agents/`、`references/` 和 `scripts/`。

```powershell
$base = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$dest = Join-Path $base 'skills\codex-visible-terminal'
if (Test-Path $dest) { throw 'Skill already exists. Review local settings before updating.' }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path .\codex\* -Destination $dest -Recurse
Test-Path (Join-Path $dest 'SKILL.md')
Test-Path (Join-Path $dest 'references\native-terminal.md')
```

两项检查都应返回 `True`。如果已经安装过，先比较新旧内容。更新时保留本机的 CLI 路径和自定义说明。

## 3. 只授权 Codex 操作演示会话

由本地操作者执行下面的命令。授予的权限包括读屏、申请租约和输入，不包括新建或关闭会话。若要让 Codex 打开 Windows Terminal 窗口并请求置前，在 `grant` 命令中加上 `--allow open --allow focus`。

多个 Codex 对话共用此授权时，每个对话保留一个独立的[对话 UUID](../bridge/INPUT.zh-CN.md#多个对话共用一个客户端)。在 `acquire`、`read`、`wait`、`line`、`text`、`key`、`renew`、`operation-status`、`release` 和 Agent 的 `close` 中传入 `--conversation-id UUID`。版本支持时，`new` 也要传入同一 ID。不要把 UUID 写进共用的环境文件。配套的 0.3.1 RC.1 版本可以在**执行下方代码前**为授权命令加上 [`--require-conversation`](../bridge/ACCESS.zh-CN.md#多个对话共用一份授权)。核对 `access.requireConversation`，开启后漏传会返回 `CONVERSATION_REQUIRED`。需要分别控制访问和撤销时，应独立授权。

```powershell
$clientName = 'codex'
$grant = node $cli grant --role agent --name $clientName --session $session.id --allow read --allow lease --allow input | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Grant failed' }
$credential = Join-Path $info.runtimeDirectory "client-$($grant.principalId).json"
$envFile = Join-Path $info.runtimeDirectory "$clientName-$($grant.principalId).env"
$settings = @(
  "VTB_RUNTIME_DIR=$($info.runtimeDirectory)"
  "VTB_CREDENTIAL_FILE=$credential"
  "VTB_BROKER_INSTANCE_ID=$($info.brokerInstanceId)"
  'VTB_AUTO_TAKEOVER=1'
)
[IO.File]::WriteAllLines($envFile, $settings, [Text.UTF8Encoding]::new($false))
node "--env-file=$envFile" $cli --compact info
```

核对 `health.status` 为 `ready`、`access.role` 为 `agent`、`access.displayName` 为 `codex`，且 `brokerInstanceId` 与 `$info.brokerInstanceId` 一致。环境文件会指向凭据文件。两个文件都留在本机，不要把内容发到聊天里。

```powershell
node "--env-file=$envFile" $cli --compact list --status active
```

列表中应该能看到演示会话。执行下面这一行，打印适用于本机的完整查询命令。

```powershell
'node "--env-file={0}" "{1}" --compact info' -f $envFile, $cli
```

## 4. 试一次人机交接

打开能加载这个 Skill 的 Codex 对话，把上一步打印出的**命令**和下面这段话一起发给它。希望以后的对话也能直接使用时，可以把这条命令写入本机的 Codex 使用说明，保留现有的权限设置。

> 用 `$codex-visible-terminal` 和我给你的命令连接 VTB。每次调用都保留相同的 Node 参数和 CLI 路径。给本对话保留一个 UUID，读屏和租约相关调用用 `--conversation-id` 传入。找到已有的 `demo` 会话，先读屏告诉我谁在控制。如果终端空闲，且 PowerShell 提示符下没有未提交的内容，就申请租约，重新读屏，打印 `$PID`，然后释放租约。保留这个会话。

返回的进程号应该和 `$session.pid` 相同。执行长任务时，默认可以直接打字接管。按 `Ctrl+] g` 交还。如果希望 Agent 控制时必须先按 `Ctrl+] t`，请在**打开视图的客户端**环境里设置 `VTB_AUTO_TAKEOVER=0`。已经打开的窗口不会自动改变策略。

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| Codex 找不到 Skill | 检查 `$CODEX_HOME` 或默认目录 `~/.codex`。避免多套一层 `codex/codex-visible-terminal`。 |
| 打开窗口、查询日志或关闭会话时出现 `FORBIDDEN` | 演示凭据没有这些权限。需要时先查看[授权范围](../bridge/ACCESS.zh-CN.md)。 |
| 重启后出现 `STALE_INSTANCE` | 核对新 Broker，创建或选定会话，重新授权，并更新给 Codex 的查询命令。 |
| 出现 `RESTRICTED_PROFILE` | 当前权限策略限制使用桥接服务。保留限制，使用已获批准的工作方式。 |

如果需要操作 Codex Desktop 已经打开的 Windows 控制台，可查看[原生终端助手](native-terminal.zh-CN.md)（[英文原件](../../codex/references/native-terminal.md)）。它使用 Python 和 Windows 控制台接口，会核对进程身份、用户、完整性级别和权限配置。原生控制台有自己独立的状态，无法通过这个助手迁入 VTB，也不能用它绕过拒绝授权的操作。

接入 stdio MCP 或其他 Agent 时，参见[客户端说明](../bridge/CLIENTS.zh-CN.md)。只想撤销这次授权时，确认 `$grant` 仍然指向 Codex，再在原窗口运行 `node $cli revoke $grant.principalId`。
