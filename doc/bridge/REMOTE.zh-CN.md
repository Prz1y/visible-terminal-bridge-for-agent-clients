# 通过 OpenSSH 委派连接 VTB

[English](REMOTE.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

默认端点是本地用户管道或 Unix 套接字。Broker 所在主机掌管 PTY、屏幕、权限检查、输入租约和操作记录。根据 Broker 应运行在哪台机器上选择连接方式。

| 目标 | 连接方式 |
| --- | --- |
| 共享到测试服务器的 SSH 连接 | 在本地 VTB PTY 内运行 OpenSSH。测试服务器只需正常的 SSH 服务。 |
| 共享 UART 或 BMC Serial over LAN（SOL）控制台 | 在本地 VTB PTY 内运行兼容的命令行串口或 SOL 程序，使用该程序的设备和认证配置。 |
| 协作操作另一台机器上 Broker 持有的会话 | 按本指南配置委派 SSH 中继，使用 `VTB_SSH_HOST`。目标端需运行匹配的 VTB Broker 和中继。 |

进行[SIT 测试](SIT.zh-CN.md)时，本地 PTY 把 SSH 或串口输入交给正在运行的客户端程序，再由该程序将命令或按键发送到远程设备。程序的 PID 和退出状态属于 Broker 所在主机。SSH、SOL 和硬件实际状态需在目标端核实。本地会话保持 `VTB_SSH_HOST` 未设置。

本地适配器还支持在交互式 SSH Bash 中用 `line --capture ssh-bash` 或 MCP 的 `terminal_input.capture` 选用 `ssh-bash`，执行非敏感前台命令并保留双流日志。此时 `VTB_CAPTURE_SSH_HOST` 选择获准的 SFTP 别名，应确认该别名与 Bash 所在的实际主机及账号一致。传输使用临时远程目录，[完整命令日志](CLIENTS.zh-CN.md#命令回执与引导应答)保存于本地适配器所在主机。命令采集和引导应答都需要连接本地 VTB Broker。

## 操作员配置

1. 在目标端的私有运行目录中使用匹配的协议 3 安装启动获准的常驻 Broker。通过[本地授权](ACCESS.zh-CN.md)为每个 SSH 身份分别签发普通委派凭据。中继不接受[托管绑定](BINDINGS.zh-CN.md)。仅开放需要的会话和操作。observer 可先授予 `read`。人工查看器需要 `read`、`attach`，根据用途增加 `human-input` 和 `resize`。向现有会话写入的 Agent 需要 `read`、`lease` 和 `input`。
2. 由管理员配置目标端 SSH 服务。把每个客户端认证身份绑定到**固定命令**，以 Broker 账户执行并使用匹配的私有凭据文件。限制来源地址，禁止其他命令、PTY 分配、任意环境转发、端口转发及 Agent 转发。使用专用 SSH 密钥和服务端强制策略，例如 OpenSSH 的 [authorized_keys 限制](https://man.openbsd.org/sshd#AUTHORIZED_KEYS_FILE_FORMAT)。策略可写作 `restrict,from="<approved CIDR>",command="/opt/vtb/relay-for-review" <public key>`。包装脚本由操作员持有，忽略客户端请求的命令，使用固定且可信的路径。Unix 目标可使用以下包装脚本。

   ```sh
   #!/bin/sh
   export VTB_RUNTIME_DIR=/private/path/to/this/broker
   export VTB_CREDENTIAL_FILE='/private/path/to/this/broker/client-<principal-uuid>.json'
   exec /opt/vtb/bin/vt-bridge relay
   ```

   使用前替换示例路径和 ID。强制命令必须能调用 Node，stdout 只输出逐行 JSON。VTB 依赖现有 SSH 服务及管理员维护的授权策略。能登录 shell 并访问操作员文件的账户已经获得操作系统级信任，须相应限制。
3. 在客户端配置获准的 SSH 别名，指定预期用户、密钥和已核实的服务端主机密钥。主机选择器允许字母、数字、点、下划线和连字符（1–128 个字符，首字符必须是字母或数字）。SSH 用户在可信配置文件中指定。客户端直接调用系统 `ssh`，请求 `vt-bridge relay`，且不分配 SSH PTY。它强制批处理认证和严格的主机密钥检查，禁用转发、连接复用及 LocalCommand，并使用服务器存活检查。可用 `VTB_SSH_CONFIG` 指定客户端所在主机上可信 [SSH 客户端配置](https://man.openbsd.org/ssh_config)的绝对路径。

## 使用已有的远程会话

使用已安装匹配本地客户端的新 PowerShell 终端。该中继环境的 `VTB_CREDENTIAL_FILE` 保持未设置，由服务端固定命令选择相应授权。首次发现时先不设置以前的实例锁定和远程运行目录锁定。示例使用普通读取授权。如果 agent 授权要求[每个对话提供 UUID](ACCESS.zh-CN.md#多个对话共用一份授权)，在 `read` 和其他相关调用中传入 `--conversation-id UUID`。

```powershell
$env:VTB_SSH_HOST = 'approved-review'
$info = vt-bridge info | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$info.brokerRunning -or $info.transport -ne 'ssh') { throw 'Discovery failed' }
$info | Select-Object sshHost, runtimeId, brokerInstanceId, protocol, access
# Verify the displayed endpoint, instance, protocol and grant with the operator.
$env:VTB_SSH_RUNTIME_ID = $info.runtimeId
$env:VTB_BROKER_INSTANCE_ID = $info.brokerInstanceId
vt-bridge list --status active
$sessionId = Read-Host 'Enter the verified remote session UUID'
vt-bridge read $sessionId
```

MCP 服务使用同一环境，从**客户端**安装目录启动。远程 info 返回的路径属于目标主机。一起保留远程会话 UUID、主机、运行目录和实例标识。远程创建时显式指定的 `cwd` 指目标端文件系统，未指定工作目录时使用 Broker 自身的工作目录。远程 `attach` 在本地渲染目标会话。获准的 `open` 会请求目标端 Windows Terminal 打开窗口，能否打开取决于目标平台和桌面环境。核对 `open` 回执中的 `state` 和 `reason`，或自动打开视图的创建回执中的 `view` 和 `attachError`。本地操作继续使用原有的本地终端环境。

## 中继协议与故障处理

SSH 命令沿用[协议 3](PROTOCOL.zh-CN.md)中有大小限制的逐行 JSON 帧和 ID。首条消息是传输层 hello，包含 `minProtocol`、`maxProtocol`、可选的 `role`、`requireCapabilities`、`lifecycleEvents` 以及真实的 `permissionProfile`，必须省略 `token` 和 `principalId`。中继用分配给它的普通授权在目标本地认证，可降为 observer。禁止操作员访问、自动启动和回退到本地运行目录。之后的调用遵循正常协议，包括实例保护。CLI 每次建立新 SSH 连接。MCP 最多复用八路已认证的 SSH 连接，每路同时只服务一次调用。查看器单独保持连接。

按传输错误处理 `SSH_HOST_KEY`、`SSH_AUTH_FAILED` 和 `SSH_UNAVAILABLE`。shell 辅助程序不可用或 SSH 错误无法识别时，也可能返回 `SSH_UNAVAILABLE`。与操作员一起核实主机密钥、SSH 身份及目标端固定命令。若目标端拒绝授权或协议，应单独排查目标 Broker。

输入后中继断开时，已提交请求可能已到达运行中的 PTY。保留原操作 ID，重连锁定的实例，检查控制权与租约、查询操作并同步屏幕。结果未知时，先核实独立证据再采取行动。转发连接中断后，PTY 仍由目标端运行中的 Broker 管理。Broker 重启后需重新授权并重新核验目标。若 SSH 或 SOL 本身是 PTY 内运行的程序，按 [PTY 行为说明](PTY.zh-CN.md)分别判断查看器断开、本地进程退出和设备端实际任务状态。

## 复现

在源码 `bridge/` 目录下执行 `npm run test:relay`，使用隔离的 stdio 和真实 Broker。可选的 `python test/ssh-loopback.py` 使用 OpenSSH、Python 3.10+、Paramiko、cryptography、两个私有运行目录、临时密钥和临时的 127.0.0.1 监听端口。它在一台机器上验证加密传输，刻意丢失一次输入回执，查询原操作，并测试本地人员从 SSH Agent 手中接管后交还。Bash 5 和 SFTP 可用时，该测试还会验证交互式 SSH 命令双流采集及传输故障。双机现场验收还需要获准的 SSH 身份、来源限制和真实的远程 Broker。
