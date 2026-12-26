# 在 Codex 中使用 VTB

[English](README.md) · **简体中文** · [项目首页](../README.zh-CN.md) · [终端操作指南](../bridge/README.zh-CN.md) · [接入其他 Agent](../AGENT-INTEGRATION.zh-CN.md) · [工作原理](../HOW-IT-WORKS.zh-CN.md) · [Skill 中文译文](SKILL.zh-CN.md)

Codex 可以通过本地 VTB CLI 或 MCP 适配器接入共享终端。[Codex Skill](../../codex/SKILL.md) 提供核对会话、申请控制权、发送输入和交还控制权的操作流程。多次工具调用可以继续使用同一个 SSH 或交互式硬件控制台。

## 1. 准备共享终端

先按[首页的 Windows 演示](../README.zh-CN.md#在-windows-11-上试一次)操作到交还控制权，保留演示会话。以下命令在最初的 PowerShell 操作者窗口中执行，当前目录为仓库根目录。这个窗口里已经有 `$cli`、`$session`、`$info` 和 `$view`。

本文使用 **VTB 0.5.0（协议 3）**。从同一份源码取用 `codex/` 里的 Skill 和 `bridge/` 里的运行程序。已有旧版安装时，请[同步升级 Broker 和客户端](../bridge/RELEASE.zh-CN.md#升级到-050)。CLI 示例使用支持 `--env-file` 的 Node.js 24 或 26。

## 2. 安装 Skill

首次安装时，把 `codex/` 里面的内容复制到 Skill 目录。最终路径应为 `skills/codex-visible-terminal/SKILL.md`，旁边还要有 `agents/`、`references/` 和 `scripts/`。

```powershell
$base = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$dest = Join-Path $base 'skills\codex-visible-terminal'
if (Test-Path $dest) { throw 'Skill already exists. Review local settings before updating.' }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path .\codex\* -Destination $dest -Recurse
Test-Path (Join-Path $dest 'SKILL.md')
Test-Path (Join-Path $dest 'references\native-terminal.md')
```

两项检查都应返回 `True`。如果已经安装过，先比较新旧版本，更新时保留本机的 CLI 路径和自定义说明。

## 3. 只授权 Codex 操作演示会话

由本地操作者执行下面的命令。授权范围是演示会话的读屏、申请租约和输入。若获准执行命令采集或保存终端输出，签发时添加 `--allow history`。若要让 Codex 打开自己的 Windows Terminal 视图并请求置前，添加 `--allow open --allow focus`。新建和关闭会话需要分别授权。

多个 Codex 对话共用此授权时，每个对话保留独立的[对话 UUID](../bridge/INPUT.zh-CN.md#多个对话共用一个客户端)。在 `new`、`acquire`、`read`、`wait`、`line`、`text`、`key`、`renew`、`operation-status`、`release` 和 Agent 的 `close` 中传入 `--conversation-id UUID`。每个对话的 UUID 均独立，留在当前对话中。可以在运行下面的授权命令前加上 [`--require-conversation`](../bridge/ACCESS.zh-CN.md#多个对话共用一份授权)。核对 `access.requireConversation`，开启后漏传会返回 `CONVERSATION_REQUIRED`。需要分别控制访问和撤销时，应独立授权。

```powershell
$clientName = 'codex'
$grant = node $cli grant --role agent --name $clientName --session $session.id --allow read --allow lease --allow input | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Grant failed' }
$credential = Join-Path $info.runtimeDirectory "client-$($grant.principalId).json"
$envFile = Join-Path $info.runtimeDirectory "$clientName-$($grant.principalId).env"
$settings = @(
  ('VTB_RUNTIME_DIR="{0}"' -f $info.runtimeDirectory)
  ('VTB_CREDENTIAL_FILE="{0}"' -f $credential)
  ('VTB_BROKER_INSTANCE_ID="{0}"' -f $info.brokerInstanceId)
  'VTB_AUTO_TAKEOVER=1'
)
[IO.File]::WriteAllLines($envFile, $settings, [Text.UTF8Encoding]::new($false))
node "--env-file=$envFile" $cli --compact info
```

核对 `protocol=3`、`health.status=ready`、`access.role=agent`，`access.principalId` 与 `$grant.principalId` 一致，`access.displayName=codex`，运行环境 ID 和 Broker 实例 ID 与 `$info` 一致。环境文件和凭据文件均保留在本机，不要把文件内容发到聊天中。Node 优先使用继承的环境变量，请确认客户端已有的 `VTB_*` 设置与新文件一致。

```powershell
node "--env-file=$envFile" $cli --compact list --status active
```

列表中应该能看到演示会话。执行下面的命令，打印交给 Codex 的查询命令和准确的会话 UUID。

```powershell
'node "--env-file={0}" "{1}" --compact info' -f $envFile, $cli
$session.id
```

## 4. 试一次人机交接

打开能加载这个 Skill 的 Codex 对话，把上一步打印的查询命令、会话 UUID 和下面这段话一起发给它。授权有效期间，可以把查询命令写入本机的 Codex 使用说明供后续对话使用，保留原有权限策略。

> 用 `$codex-visible-terminal` 和我给你的查询命令、会话 UUID 连接 VTB。每次调用都沿用截至 `--compact` 的 CLI 前缀。本对话始终使用同一个对话 UUID。读取演示会话的屏幕，告诉我谁在控制。如果终端空闲且 PowerShell 提示符下没有未提交的内容，就用 `--include-snapshot` 申请租约并检查返回的画面。输入时传入当前控制代次、检查过的屏幕版本和新的操作 UUID。运行 `Write-Output ('VTB_READY_' + $PID)`，核对新输出的进程号与演示会话一致，再通过 `--lease-stdin` 释放租约。保留这个会话。

返回的进程号应与 `$session.pid` 相同。Agent 持有租约时，底栏显示 `AGENT codex`。默认可以直接打字接管。按 `Ctrl+]`，松开后再按 `g`，将当前输入上下文一并交还。如果希望 Agent 控制期间必须主动接管，在打开新视图的客户端环境里设置 `VTB_AUTO_TAKEOVER=0`，再用 `Ctrl+]`、`t` 接管。已有视图沿用原设置。

## SSH 和硬件测试终端

接入成功后，将已获授权的会话 UUID 和任务交给 Codex。在托管 Shell 中通过 `ssh -tt user@host` 建立 SSH 连接，核实实际机器和当前任务。串口或 BMC SOL 调试时，在共享 Shell 中启动外部交互式控制台客户端。人与 Agent 可以在同一个终端中完成菜单选择和其他交互诊断。敏感提示由人私密输入，再交还原会话。关于命令回执和连续本地日志，参见 [SIT 实用指南](../bridge/SIT.zh-CN.md)、[前台命令采集](../bridge/CLIENTS.zh-CN.md#采集前台命令)和[私密输入](../bridge/SECRETS.zh-CN.md)。

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| Codex 找不到 Skill | 检查 `$CODEX_HOME` 或默认目录 `~/.codex`。避免多套一层 `codex/codex-visible-terminal`。 |
| 打开视图、命令采集、查询日志或关闭会话时出现 `FORBIDDEN` | 核对演示授权。命令采集和输出导出需要 `history`，管理会话和视图需要对应权限。参见[授权范围](../bridge/ACCESS.zh-CN.md)。 |
| `UNSUPPORTED_VERSION` | Broker、CLI 和视图需使用配套的协议 3 组件。升级后检查 CLI 路径并重启适配器。 |
| 重启后出现 `STALE_INSTANCE` | 核对新 Broker，创建或选定会话，重新授权，并更新给 Codex 的查询命令。 |
| 出现 `RESTRICTED_PROFILE` | 当前权限策略限制使用桥接服务。保留限制，使用已获批准的工作方式。 |

获准使用 Codex Desktop 原生控制台作为备用方式时，可查看[原生终端助手](native-terminal.zh-CN.md)（[英文原件](../../codex/references/native-terminal.md)）。原生控制台有独立状态，助手通过 Python 和 Windows 控制台接口核对进程身份、用户、完整性级别及权限配置。使用时遵守当前 Codex 的权限流程。

接入 stdio MCP 或其他 Agent 时，参见[客户端说明](../bridge/CLIENTS.zh-CN.md)。只想撤销这次授权时，确认 `$grant` 仍然指向 Codex，再在原窗口运行 `node $cli revoke $grant.principalId`。
