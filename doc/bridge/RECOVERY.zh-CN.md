# Broker 故障后找回仍在运行的 Windows PTY

[English](RECOVERY.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

恢复默认关闭。Windows CI 用一次性测试程序检查 PID 连续性和内存计数器。仅查看器断开时，重新连接原 Broker 即可。确认原 Broker 进程已退出后，才需要用此处的恢复流程。

## 运行前设置

在获准的操作员 PowerShell 中选择专属私有运行目录。务必在启动**之前**设置宽限期。已运行的 Broker 会沿用原来的策略。

```powershell
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA 'VTB\lab'
$env:VTB_RECOVERY_MS = '300000'
vt-bridge start
vt-bridge info
```

未设置或设置为 `0` 时关闭恢复。设置 30000 至 3600000 之间的整数，单位为毫秒，给本地操作员留出认领失去控制进程的终端的时间。选择原会话时记下会话 UUID、Broker 实例和本地程序 PID。只有未使用环境变量秘密引用启动的 Windows 会话可以恢复。敏感任务应关闭此功能，除非策略允许操作员接管。

仅符合条件的 Windows 辅助进程使用 Node 的 `detached` 选项。这会避开 [libuv 在父进程退出时的清理](https://github.com/libuv/libuv/blob/v1.x/src/win/process.c#L1046-L1085)，同时保留 Broker 的进程句柄和 IPC 通道。该选项不会请求脱离 Windows 作业对象，也不会改变外层作业的规则。

## Broker 崩溃后

在本地真实操作员终端选中原运行目录，执行以下命令。不要重新启动原命令的另一个副本。

```powershell
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA 'VTB\lab'
vt-bridge recover
$old = Read-Host 'Original session UUID'
vt-bridge recover $old
```

1. 将 `sourceSession`、`sourceInstance` 和 `pid` 与事先记录的标识逐一核对。发现命令只列出已登记的候选项。若锁定了源实例，结果会按该实例筛选。连接时会先验证新端点与实例，再使用它的凭据。
2. 原辅助进程可能仍持有真实进程和 PTY 句柄。它暂停转发，确认原所有者 PID 已消失后，才可在原运行目录下新建私有目录，成为单会话 Broker。它沿用标准本地管道和授权流程，不启动替代程序、不重放按键，也不接受新会话。
3. 首位本地操作员必须在 `claimBy`（UTC）之前连入。宽限期从原控制通道丢失时算起，包含私有 Broker 初始化的时间。预期看到 `PRIVATE YOU`。屏幕模型已重建，以前的解析文本、终端模式、未保存的采集字节、订阅、旧授权、输入回执和租约都不可用。故障前后的输出可能丢失或暂时阻塞。**程序里仍可能留有半行输入**。检查当前程序，需要时让它安全重绘。不要直接按 Enter 或重放原命令。
4. 确认连入后，首次认领期限即取消。按 Ctrl+] 再按 d 可分离，重连时仍用 `recover` 加原 UUID。若要重新共享，改用返回的恢复运行目录、**新** Broker 实例 ID 和**新**会话 UUID，签发范围明确的新授权。应用清空两个屏幕缓冲区和历史后才能结束私密模式。按 Ctrl+] 再按 g 明确交接。
5. PTY 退出后恢复 Broker 也会结束。无人认领时，辅助进程在到期时请求关闭。若恢复初始化失败，也会请求关闭原生句柄并等待退出通知。没有原生退出证据时，进程结果仍未知。主动关闭时需选对恢复端点和精确的新会话 ID。连接丢失无法证明远程任务已经结束。

## 无法恢复的情况

原生辅助进程死亡、系统关机、整个进程树丢失或恢复进程再次崩溃，都无法通过重连修复。Windows 可以回收作业及其全部子进程，VTB 不会绕过此限制。原 Broker 重启会获得独立身份。原运行目录的[托管绑定](BINDINGS.zh-CN.md)不授予恢复运行目录的权限。

若任务必须跨工作站重启继续运行，启动前就在**远程**使用获准的持久运行工具。远端已用 tmux 时，通过正常校验主机密钥的 SSH 重新登录，查看 `tmux list-sessions`，确认原会话后再用 `tmux attach-session -t NAME` 连接。恢复操作前核对 PID、标记和日志。这需要新的 SSH 连接。VTB 无法恢复 TCP 连接、已经退出的远程进程或只存在于工作站上的任务。
