# Windows 原生终端

[英文原件](../../codex/references/native-terminal.md) · [Codex 接入](README.zh-CN.md) · [Skill 中文译文](SKILL.zh-CN.md)

获准使用原生终端作为备用方式时，操作当前对话可见的终端。面板背后的 Windows 控制台可以接收真实键盘事件，提供当前屏幕与光标状态。随 Skill 提供的 Python 助手只使用标准库和公开的 Windows 控制台 API。应用中可见的原生控制台、VTB 托管 PTY 和 `exec_command` 的 PTY 各自拥有独立会话。

## 绑定可见终端

1. 工具可用时，通过 `mcp__codex_app__read_thread_terminal({})` 读取当前对话的终端。已有合适连接时，核实机器身份和当前活动后复用。用户正操作时保留原会话。
2. 没有合适的终端时，先运行助手的 `list`，再通过 `mcp__codex_app__open_in_codex({target:{type:"terminal"}})` 打开终端，重新读取应用终端。`queued` 可能表示面板尚未启动。等待实际输出，将新 Shell 进程与当前对话对应起来。应用终端 ID 和 `exec_command` 的会话 ID 相互独立。
3. 用 `match` 匹配当前应用终端准确的光标行或有辨识度的可见文字。之后所有输入都使用返回的完整 `target`（PID 和进程创建时间）。通过 `read` 核实屏幕。匹配多个终端时，增加有辨识度的文字，或对照刚打开的 Shell。仍无法唯一确定目标时，先请用户提供唯一标记，再输入。

以实际安装的 Skill 根目录为基准找到 `scripts/terminal.py`。从英文原件所在的 `references/` 目录向上一级就是 Skill 根目录。以下使用默认安装目录或 `CODEX_HOME`。在执行匹配前，将 `$prompt` 和 `$distinctScreenText` 分别设为当前对话可见的准确光标行和有辨识度的文字片段。

```powershell
$base = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$terminal = Join-Path $base 'skills/codex-visible-terminal/scripts/terminal.py'
python $terminal list
$match = python $terminal match --line $prompt --contains $distinctScreenText | ConvertFrom-Json
if ($LASTEXITCODE -or !$match.unique) { throw 'Identify the exact visible terminal' }
$target = $match.matches[0].target
$screen = python $terminal read --target $target | ConvertFrom-Json
$screen
```

若提示符本身即可唯一确定目标，也可只使用 `match --line $prompt`。若分开调用 Shell 工具，重新建立这些控制变量或直接传值。可见终端本身持续运行。`read` 返回当前文本屏幕、光标位置和 `cursor_line`。进行命令输入时，将最新检查过的光标行作为匹配条件，每次操作后重新读屏。调整窗口大小或提示符变化后需要再读一次。最近的输出若已滚出当前画面，可通过应用的终端快照查看。

## 与会话交互

在已经核实且空闲的 Linux Shell 中，使用刚取得的屏幕信息提交一条命令。

```powershell
$command = 'hostname; id; tty; printf ''%s\n'' "$SSH_CONNECTION"'
python $terminal line --target $target --expect-line $screen.cursor_line --text $command
python $terminal read --target $target
```

`line` 提交一条命令并按 Enter。`text` 输入待编辑文字，例如用当前提示符运行 `text --target $target --expect-line $prompt --text 'cd /tm'`。`key` 接受命名按键，包括方向键、`tab`、`enter`、`esc`、`ctrl-c`、Ctrl+A 至 Ctrl+Z 和常用导航键及功能键。需要时用 `--expect-contains` 在操作前核对有辨识度的 TUI 画面。输入命令或密码时，助手要求当前光标行与之前看到的内容完全一致。返回值只确认输入事件已提交。通过读取终端、检查实际结果来判断命令是否成功或中断。

优先使用已有 SSH 密钥或让用户直接输入密码。已获授权由 Agent 输入密码时，在不回显的终端使用 `secret --target $target --expect-line $passwordPrompt`，通过 `write_stdin` 向隐藏输入提示传入密码。也可添加 `--env $secretVariable`，指定已包含秘密值的环境变量名。不要把凭据放入命令参数、屏幕日志、证据、Skill 或报告。在可见面板核实登录结果。

用户接管后停止发送输入。助手每次调用执行一个操作，原会话保留供人工使用。恢复操作前先读取当前画面，继续使用仍有效的已绑定目标。

## 测试机 SSH 流程

- 从对话和项目记录取得已授权的凭据、目标和测试范围。遵守全局及项目关于机器身份、占用情况、证据和结论的要求。
- 在空闲的本地 PowerShell 面板设置 `$env:TERM = 'xterm-256color'`，使用实际获准的账户和地址运行 `ssh -tt -o ConnectTimeout=8 user@host`。保持正常的 OpenSSH 主机密钥校验。主机密钥变化时，先确认正确指纹并固定核实后的密钥再连接。发送下一次输入前读取提示符。
- 登录远程 Shell 后，通过 `hostname`、`id`、`tty`、`SSH_CONNECTION` 或项目指定的身份检查确认机器和连接。跨命令和 TUI 交互保留同一 SSH 会话。测试前检查占用和用例先决条件。长时间测试继续使用官方运行器或规定的持久执行方法，按原有取证流程归档完整结果。
- 需要时沿用既定脚本部署及文件传输方式。可见终端不可用、被无关会话占用或当前权限配置不允许使用时，采用已有的获准 SSH 路径，说明对任务有影响的替代方式。测试原本要求的只读监测和并行自动化继续走各自的执行路径。

## 串口和 BMC SOL

在已核实的可见原生 Shell 中启动获准的交互式串口客户端或 BMC SOL 客户端。确认配置的串口设备或 BMC 地址，以及控制台显示的机器。输入前检查当前活动，通过助手普通的 `text` 和 `key` 操作完成导航。电源操作和其他改变机器状态的操作须遵守已授权的测试范围。连续输出使用控制台客户端的原始日志或项目既有采集方式保存。

## 权限边界

助手只可用于当前 Windows 会话中已获准且用户可见的控制台。它检查实际 Codex 权限配置、终端进程身份、用户令牌和完整性级别。通过验证的 `danger-full-access` 配置允许连接。若当前配置或终端访问受限，使用获准的原生执行或权限流程。不得修改权限配置环境变量、提权或借终端绕过拒绝。优先使用标准用户终端。已经提权的控制台可用于已获准的普通操作，助手本身不请求提权。
