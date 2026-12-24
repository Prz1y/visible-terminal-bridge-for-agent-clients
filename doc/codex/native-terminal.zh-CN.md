# Windows 原生终端

[英文原件](../../codex/references/native-terminal.md) · [Codex 接入](README.zh-CN.md) · [Skill 中文译文](SKILL.zh-CN.md)

获准使用原生终端作为备用方式时，操作当前对话可见的终端。面板背后的 Windows 控制台可以接收真实键盘事件，提供当前屏幕与光标状态。随技能提供的 Python 助手只使用标准库和公开的 Windows 控制台 API。`exec_command` 的 PTY 和应用中可见的终端是两个独立会话。

## 绑定可见终端

1. 通过 `mcp__codex_app__read_thread_terminal` 读取当前对话的终端。已有合适连接时，核实机器身份和当前活动后复用。用户正操作时保留原会话。
2. 没有合适的终端时，先运行助手的 `list`，再通过 `mcp__codex_app__open_in_codex({target:{type:"terminal"}})` 打开终端，重新读取应用终端。`queued` 可能表示面板尚未启动。等待实际输出，将新 shell 进程与当前对话对应起来。不要把 `exec_command` 的会话 ID 当作应用终端 ID。
3. 用 `match` 匹配当前应用终端的准确提示符或有辨识度的可见文字。之后所有输入都使用返回的完整 `target`（PID 和进程创建时间）。通过 `read` 核实屏幕。匹配多个终端时，增加其他有辨识度的文字，或对照刚打开的 shell。仍无法唯一确定目标时，先请用户提供唯一标记，再输入。

以实际安装的技能根目录为基准找到 `scripts/terminal.py`。从英文原件所在的 `references/` 目录向上一级就是技能根目录。以下示例使用本机安装位置。

```powershell
$terminal = Join-Path $env:CODEX_HOME 'skills/codex-visible-terminal/scripts/terminal.py'
python $terminal list
python $terminal match --line $prompt --contains $distinctScreenText
python $terminal read --target $target
```

将 `$target` 设为唯一匹配项的 `target` 值，`$prompt` 为实际看到的提示符，必要时把当前对话中的特征文字原样填入 `$distinctScreenText`。如果是分开的 shell 工具调用，重新建立这些控制变量或直接传值。可见终端本身会继续运行。`read` 返回当前文本屏幕、光标位置和 `cursor_line`。把这行的准确内容用作预期提示符，发送输入后重新读取。调整窗口大小或提示符变化后可能需要再读一次。最近输出若已滚出当前画面，可通过应用的终端快照查看。

## 与会话交互

```powershell
$command = @'
hostname; tty; printf '%s\n' "$SSH_CONNECTION"
'@
python $terminal line --target $target --expect-line $prompt --text $command
python $terminal text --target $target --expect-line $prompt --text 'cd /tm'
python $terminal key --target $target tab
python $terminal key --target $target enter
python $terminal key --target $target ctrl-c
python $terminal key --target $target esc
```

`line` 提交一条命令并按 Enter。`text` 输入待编辑文字。`key` 接受命名按键，包括方向键、Tab、Enter、Esc、Ctrl+A 至 Ctrl+Z 和常用导航键及功能键。需要时用 `--expect-contains` 在操作前核对有辨识度的 TUI 画面。输入命令或密码时，助手要求当前光标行与之前看到的内容完全一致。返回值只确认输入事件已提交。通过读取终端、检查实际结果来判断命令是否成功或中断。

优先用已有 SSH 密钥或让用户直接输入密码。用户已授权 Agent 输入密码时，在不回显的终端使用 `secret --target $target --expect-line $passwordPrompt`，通过 `write_stdin` 向它的提示输入密码，或使用 `secret --env $secretVariable` 从指定的秘密环境变量读取。不要把凭据放入命令参数、屏幕日志、证据、技能或报告。在可见面板核实登录结果。

用户接管后停止发送输入。助手每次执行一个操作，会话继续保留供人工使用。恢复操作前先读取当前画面，已绑定的目标仍有效时继续使用它。

## 测试机 SSH 流程

- 从对话和项目记录取得已授权的凭据、目标和测试范围。遵守全局及项目关于机器身份、占用情况、证据和结论的要求。
- 在空闲的本地 PowerShell 面板设置 `$env:TERM = 'xterm-256color'`，使用实际获准的账户和地址运行 `ssh -tt -o ConnectTimeout=8 user@host`。保持正常的 OpenSSH 主机密钥校验。主机密钥变化时，先确认正确指纹并固定核实后的密钥再连接。发送下一次输入前读取提示符。
- 登录远程 shell 后，通过 `hostname`、`id`、`tty`、`SSH_CONNECTION` 或项目指定的身份检查确认机器和连接。跨命令和 TUI 交互保留同一 SSH 会话。测试前检查占用和用例先决条件。长时间测试继续使用官方运行器或规定的持久执行方法，按原有取证流程归档完整实测结果。
- 需要时沿用既定脚本部署及文件传输方式。可见终端不可用、被无关会话占用或当前权限配置档不允许使用时，采用已有的获准 SSH 路径，说明对任务有影响的替代方式。测试原本要求的只读监测和并行自动化继续走各自的执行路径。

## 权限边界

助手只可用于当前 Windows 会话中已获准且用户可见的控制台。它检查实际 Codex 权限配置档、终端进程身份、用户令牌和完整性级别。通过验证的 `danger-full-access` 配置档允许连接。若当前配置档或终端访问受限，使用获准的原生执行或权限流程。不得修改权限配置环境变量、提权或借终端绕过拒绝。优先使用标准用户终端。已经提权的控制台可用于已获准的普通操作，助手本身不请求提权。
