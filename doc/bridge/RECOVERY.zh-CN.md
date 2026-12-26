# Broker 故障后找回仍在运行的 Windows PTY

[English](RECOVERY.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

恢复默认关闭。Windows CI 用一次性测试程序检查 PID 连续性和内存计数器。仅查看器断开时，重新连接原 Broker 即可。确认原 Broker 进程已退出后，才需要用此处的恢复流程。

## 运行前设置

在获准的操作员 PowerShell 中保持 `VTB_CREDENTIAL_FILE` 和 `VTB_SSH_HOST` 未设置，选择专属私有运行目录。务必在启动**之前**设置宽限期。已运行的 Broker 会沿用原来的策略。

```powershell
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA 'VTB\lab'
$env:VTB_RECOVERY_MS = '300000'
vt-bridge start
vt-bridge info
```

未设置或设置为 `0` 时关闭恢复。Windows 上可设置 30000 至 3600000 之间的整数，单位为毫秒，给本地操作员留出认领失去 Broker 的终端的时间。在 `vt-bridge list` 中核对运行中会话的 `recoveryMs`，记下会话 UUID、Broker 实例和本地程序 PID。只有未使用环境变量秘密引用启动的 Windows 会话可以恢复。敏感任务应关闭此功能，除非策略允许操作员接管。

仅符合条件的 Windows 辅助进程使用 Node 的 `detached` 选项。这会避开 [libuv 在父进程退出时的清理](https://github.com/libuv/libuv/blob/v1.x/src/win/process.c#L1046-L1085)，同时保留 Broker 的进程句柄和 IPC 通道。该选项不会请求脱离 Windows 作业对象，也不会改变外层作业的规则。

## Broker 崩溃后

在本地真实操作员终端选中原运行目录，执行以下命令。不要重新启动原命令的另一个副本。

```powershell
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA 'VTB\lab'
vt-bridge recover
$old = Read-Host 'Original session UUID'
vt-bridge recover $old
```

1. 输入原会话 UUID 前，将 `sourceSession`、`sourceInstance` 和 `pid` 与事先记录的标识逐一核对。发现命令只列出已登记的候选项。若锁定了源实例，结果会按该实例筛选。记下选中的 `runtimeDirectory`、新 `brokerInstanceId` 和新 `session` UUID。连接时对私有恢复端点进行认证，并锁定已核实的实例。
2. 原辅助进程可能仍持有真实进程和 PTY 句柄。它暂停转发，确认原所有者 PID 已消失后，才可在原运行目录下新建私有目录 `recovery-<sourceSession>`，成为单会话 Broker。它沿用标准本地管道和授权流程，原程序仍在同一 PTY 内运行。
3. 首位本地操作员必须在 `claimBy`（UTC）之前连入。宽限期从原控制通道丢失时算起，包含私有 Broker 初始化的时间。预期看到 `PRIVATE YOU`。恢复会话的 program 标签为 `retained-pty`，新会话清单记录中 `createdBy: null`，屏幕模型也已重建。以前的解析文本、终端模式、未保存的采集字节、订阅、旧授权、输入回执、引导应答设置和租约都不可用。此前已导出的日志文件仍在磁盘上。故障前后的输出可能丢失或暂时阻塞。**程序里仍可能留有半行输入**。检查当前程序，需要时让它安全重绘。
4. 确认连入后，首次认领期限即取消，发现信息仍保留原 `claimBy` 时间戳。按 Ctrl+] 再按 d 可分离，重连时仍选择原运行目录，用 `recover` 加原会话 UUID。若要重新共享，改用候选项中记录的恢复运行目录、**新** Broker 实例 ID 和**新**会话 UUID，签发范围明确的新授权。按[私密输入规则](SECRETS.zh-CN.md#已运行的-shellssh-或-tui)恢复共享。按 Ctrl+] 再按 g 明确交接。
5. PTY 退出后恢复 Broker 也会结束。无人认领时，辅助进程在到期时请求关闭。若恢复初始化失败，也会请求关闭原生句柄并等待退出通知。没有原生退出证据时，进程结果仍未知。主动关闭时需选对恢复端点和精确的新会话 ID。再次操作远程任务前需独立核实其状态。

## 无法恢复的情况

原生辅助进程死亡、系统关机、整个进程树丢失或恢复进程再次崩溃，都无法通过重连修复。Windows 可以回收作业及其全部子进程，VTB 不会绕过此限制。原 Broker 重启会获得独立身份。原运行目录的[托管绑定](BINDINGS.zh-CN.md)不授予恢复运行目录的权限。

若任务必须跨工作站重启继续运行，启动前就在**远程**使用获准的持久运行工具。[SIT 测试](SIT.zh-CN.md)中通过 BMC SOL 或串口程序连接设备时，重新连接查看器后还需检查外部传输链路和设备的实际状态。远端已用 tmux 时，通过正常校验主机密钥的 SSH 重新登录，查看 `tmux list-sessions`，确认原会话后再用 `tmux attach-session -t NAME` 连接。恢复操作前核对 PID、标记和日志。这需要新的 SSH 连接。VTB 无法恢复 TCP 连接、已经退出的远程进程或只存在于工作站上的任务。
