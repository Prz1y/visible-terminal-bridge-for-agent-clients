# 通过 OpenSSH 委派连接 VTB

[English](REMOTE.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

默认端点是本地用户管道或 Unix 套接字。在本地 PTY **内部**运行 `ssh` 时，Broker 仍在本机。若要使用另一台机器上的 Broker，将客户端的 `VTB_SSH_HOST` 设为受信任的 OpenSSH 配置别名。该 PTY、屏幕、权限检查、输入租约和操作记录均由目标端 Broker 管理。

## 操作员配置

1. 在目标端的私有运行目录中启动获准的常驻 Broker。通过[本地授权](ACCESS.zh-CN.md)为每个 SSH 身份分别签发普通委派凭据。中继不接受[托管绑定](BINDINGS.zh-CN.md)。仅开放需要的会话和操作。observer 可先授予 `read`。人工查看器需要 `read`、`attach`，根据用途增加 `human-input` 和 `resize`。向现有会话写入的 Agent 需要 `read`、`lease` 和 `input`。
2. 由管理员配置目标端 SSH 服务。把每个客户端认证身份绑定到**固定命令**，以 Broker 账户执行并使用匹配的私有凭据文件。限制来源地址，禁止其他命令、PTY 分配、任意环境转发、端口转发及 Agent 转发。使用专用 SSH 密钥和服务端强制策略，例如 OpenSSH 的 [authorized_keys 限制](https://man.openbsd.org/sshd#AUTHORIZED_KEYS_FILE_FORMAT)。策略可写作 `restrict,from="<approved CIDR>",command="/opt/vtb/relay-for-review" <public key>`。包装脚本由操作员持有，忽略客户端请求的命令，使用固定且可信的路径。Unix 目标上的示例如下。

   ```sh
   #!/bin/sh
   export VTB_RUNTIME_DIR=/private/path/to/this/broker
   export VTB_CREDENTIAL_FILE='/private/path/to/this/broker/client-<principal-uuid>.json'
   exec /opt/vtb/bin/vt-bridge relay
   ```

   使用前替换示例路径和 ID。强制命令必须能调用 Node，stdout 只输出逐行 JSON。VTB 不会修改 sshd、打开 TCP 监听端口、安装密钥或采用用户提交的来源头。能登录 shell 并访问操作员文件的账户已经获得操作系统级信任，须相应限制。
3. 在客户端配置获准的 SSH 别名，指定预期用户、密钥和已核实的服务端主机密钥。客户端直接调用系统 `ssh`，不经过 shell。它请求 `vt-bridge relay`，不分配 PTY，强制批处理认证和严格的主机密钥检查，禁用转发，并使用服务器存活检查。可用 `VTB_SSH_CONFIG` 指定可信 [SSH 客户端配置](https://man.openbsd.org/ssh_config)的绝对路径。

## 使用已有的远程会话

在已安装匹配本地客户端的新 PowerShell 终端中执行下例。示例使用普通读取授权。如果 agent 授权要求[每个对话提供 UUID](ACCESS.zh-CN.md#多个对话共用一份授权)，在 `read` 和其他相关调用中传入 `--conversation-id UUID`。

```powershell
$env:VTB_SSH_HOST = 'approved-review'
$info = vt-bridge info | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$info.brokerRunning) { throw 'Discovery failed' }
$info | Select-Object sshHost, runtimeId, brokerInstanceId, access
# Verify all four with the operator before selecting a target.
$env:VTB_SSH_RUNTIME_ID = $info.runtimeId
$env:VTB_BROKER_INSTANCE_ID = $info.brokerInstanceId
vt-bridge list --status active
$sessionId = Read-Host 'Enter the verified remote session UUID'
vt-bridge read $sessionId
```

MCP 服务使用同一环境，从**客户端**安装目录启动。远程 info 返回的路径属于目标主机。一起保留远程会话 UUID、主机和实例标识。远程创建的显式 `cwd` 指目标端文件系统。远程 `attach` 在本地渲染目标会话，获准的 `open` 会请求目标桌面打开窗口。本地操作继续用没有设置远程选择变量的原终端。

## 中继协议与故障处理

SSH 命令沿用[协议](PROTOCOL.zh-CN.md)中有大小限制的逐行 JSON 帧和 ID。首条消息是传输层 hello，包含 `minProtocol`、`maxProtocol`、可选的 `role`、`requireCapabilities`、`lifecycleEvents` 以及真实的 `permissionProfile`。必须省略 `token` 和 `principalId`。中继用分配给它的授权在目标本地认证，可降为 observer。禁止操作员访问、自动启动和回退到本地运行目录。之后的调用遵循正常协议，包括实例保护。CLI 每次建立新 SSH 连接。MCP 可以复用已认证的 SSH 连接，每条连接同时只服务一个调用。查看器单独保持连接。

将 `SSH_HOST_KEY`、`SSH_AUTH_FAILED` 和 `SSH_UNAVAILABLE` 与目标 Broker 错误分别处理。shell 辅助程序不可用或 SSH 错误无法识别时，也可能返回 `SSH_UNAVAILABLE`。与操作员一起核实主机身份。断线后保留原操作 ID，重连锁定的实例，检查租约、查询操作并同步屏幕。结果未知时，先核实独立证据再采取行动。转发连接中断后，目标端 Broker 和 PTY 会继续运行。Broker 重启后需重新授权并重新核验目标。

## 复现

`npm run test:relay` 使用隔离的 stdio 和真实 Broker。可选的 `python test/ssh-loopback.py` 使用 OpenSSH、Python 3.10+、Paramiko、cryptography、两个私有运行目录、临时密钥和临时的 127.0.0.1 监听端口。它在一台机器上验证加密传输，刻意丢失一次输入回执，查询原操作，并测试本地人员从 SSH Agent 手中接管后交还。双机现场验收还需要获准的 SSH 身份、来源限制和真实的远程 Broker。
