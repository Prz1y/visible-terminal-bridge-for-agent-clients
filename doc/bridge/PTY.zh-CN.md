# PTY 行为与各平台检查

[English](PTY.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

每个会话对应一个 node-pty 1.1.0 终端。Broker 选择程序、绝对工作目录、argv、仅对子进程生效的环境和初始行列数。返回的 PID 属于 shell 或被启动的程序。Broker 独自维护 xterm 解析器、屏幕、控制状态和会话表。终端应答作为设备输入发回，不会占用租约。

Windows 在 node-pty 支持的系统版本（内部版本号 18309 或更高）上使用随包提供的 ConPTY DLL。退回到按控制台数字 PID 终止进程并不安全。更旧的系统会公布空后端并拒绝创建。测试中，程序正常退出后每个 PTY 都会留下一个 conout 工作线程。即使释放该线程和输入套接字，每次退出仍留下两个原生句柄。因此每个 Windows PTY 由一个 Broker 子进程托管，代价是每个活动 PTY 多运行一个 Node 进程。

通常只有继承的管道与辅助进程通信。控制通道传递启动参数和有序操作。Broker 通道丢失后，除非事先启用了有时限的 [Windows 恢复](RECOVERY.zh-CN.md)并已确认所有者死亡，否则辅助进程会按句柄关闭 ConPTY。所有者消失后，辅助进程恢复排空输出，请求关闭并等候原生退出通知。这让 node-pty 有时间完成推迟到首次终端输出后才执行的关闭。等待退出通知最多六秒。若同步原生调用卡死，等待仍可能无法完成。所有者丢失后的清理若无退出证据，进程结果仍然未知。启动失败和正常退出时都通过进程结束回收资源。

Unix 直接使用 node-pty，关闭时请求其默认的 SIGHUP。程序可以忽略信号。fork 后 exec 失败可能立即以非零状态退出。创建时的同步错误返回 `SPAWN_FAILED`。创建成功并不保证 shell 已出现提示符或命令已成功执行。

输出经 Windows 数据管道或 Unix PTY 按顺序进入各会话的 xterm 队列。管道排空机制和高低水位限制生产速度。待处理的 UTF-8 数据高水位为 1 MiB，低水位为 256 KiB，另计传输中的数据块。关闭期间继续排空输出。调整尺寸时，原生后端接受后才更新 xterm。写入确认表示 node-pty 已接受，原生层或应用层的缓冲仍可能延迟或丢失数据。

Windows Broker 将每条辅助进程确认与相应操作关联。控制通道丢失后，未完成操作以未确认结果结束，尾部输出继续排空。明确的启动失败返回 `SPAWN_FAILED`。尚未确认程序 PID 就丢失控制通道时，返回 `STATE_UNKNOWN`。

本地退出时，已交付的输出排空后才记录 node-pty 报告的退出码和可选信号。辅助进程异常结束且无退出证据时，会话标记为丢失。强制终止进程或失去所有者可能截断上游输出。仅凭本地结果无法判断 SSH 状态、远程任务成功与否或能否安全重放。

## macOS 启动辅助程序

[node-pty 1.1.0 的 npm 包](https://registry.npmjs.org/node-pty/-/node-pty-1.1.0.tgz)中两个 Darwin `spawn-helper` 文件的权限均为 `0644`（[上游问题 #850](https://github.com/microsoft/node-pty/issues/850)）。[原生加载器](https://github.com/microsoft/node-pty/blob/v1.1.0/src/utils.ts#L12-L24)优先使用本地构建，其次是预编译版本。[UnixTerminal](https://github.com/microsoft/node-pty/blob/v1.1.0/src/unixTerminal.ts#L15-L20)选择与该扩展相邻的辅助程序。在 macOS 上，[`posix_spawn`](https://github.com/microsoft/node-pty/blob/v1.1.0/src/unix/pty.cc#L775)必须先能执行此辅助程序，才能启动请求的程序。

创建 PTY 时，Broker 只检查已加载的 1.1.0 Darwin 预编译组件的执行权限。若无执行权限，可给已安装辅助程序的所有者增加执行权限（`u+x`）。文件必须是 Broker 用户拥有的普通文件，只有一个硬链接，权限为 `0644`、`0640` 或 `0600`，大小及 SHA-256 必须与包内对应架构的辅助程序完全一致。Broker 打开文件时不跟随路径末端的符号链接，检查和更新使用同一文件描述符，之后再次验证可执行性。可执行的辅助程序和源码构建不需要修改。

若辅助程序仍不可用，创建操作返回 `SPAWN_FAILED` 和针对该辅助程序的说明。共享或只读安装应通过获准的原生构建提供可执行的辅助程序。Broker 不会提权或改变签名及挂载策略。

## 在各原生主机复现

在 `bridge/` 下使用 Node >=20，按主机批准的原生构建策略执行 `npm ci`，准备私有临时目录和允许运行 PTY 的配置。每个测试会创建独立的运行目录，无须远程设备。

| 平台 | 其他要求 | 命令 | 验证范围 |
| --- | --- | --- | --- |
| Windows | ConPTY DLL、Windows PowerShell 和 CMD。桌面测试需要 Windows Terminal | `npm run test:pty`、`npm run test:access`、`npm run test:windows` | Windows CI 覆盖 ConPTY。桌面套件在 Windows 11 单独运行。 |
| Linux | /bin/sh、devpts、Unix 套接字、可用的原生 node-pty 构建 | `npm run test:pty`、`npm run test:access`、`npm test` | Ubuntu CI 使用 Node 20、24、26 |
| macOS | /bin/sh、Unix 套接字、带可执行或可修复辅助程序的 node-pty | `npm run test:protocol`、`npm run test:pty`、`npm run test:access`、`npm test` | 0.3.0 发布准备代码的 [Intel 和 ARM64 CI](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/actions/runs/51280882068)及单独的 [ARM64 / Node 20 运行记录](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/actions/runs/51287313190)。 |

检查 shell 的 cwd 和环境、子进程报告的尺寸和 PID、备用屏幕、方向键和 Ctrl+C、连续输出、有序尾部、非零退出、独立关闭、启动失败和快速退出。Windows 还检查辅助进程清理和进程句柄数。访问测试覆盖各操作系统的 IPC 权限。按实际主机分别记录系统、Node 和 node-pty 版本。
