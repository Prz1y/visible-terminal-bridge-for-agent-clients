# 从 RC.3 升级到 VTB 0.3.0

[English](DEV-AFTER-RC3.md) · [文档中心](INDEX.zh-CN.md)

**历史迁移记录。** 本页介绍[从 0.3.0 RC.3 到 0.3.0 正式版](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.3.0)的变化。使用 0.5.0-dev.0 时请看[当前安装指南](bridge/RELEASE.zh-CN.md)和[协议 3 特性表](bridge/PROTOCOL.zh-CN.md#协议-3-特性发现)。表中的专题链接指向现行文档。

VTB 0.3.0 继续使用协议 2。请等当前工作结束，再把 Broker、终端视图和 Agent 客户端一起[升级到同一版本](bridge/RELEASE.zh-CN.md)。

[0.3.0 发布时的 CI 流程](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/v0.3.0/.github/workflows/vtb.yml) 在 Windows、Linux 和 macOS 上分别使用 Node 20、24、26 运行隔离测试。macOS 的 Node 20 使用 Intel，Node 24 和 26 使用 Apple Silicon，覆盖两种原生辅助程序。Windows Terminal 桌面置前效果需要单独实测。

| 场景 | 0.3.0 处理方式 | 使用边界 |
| --- | --- | --- |
| 同一个客户端有多个对话 | 只有空闲终端才会签发写租约。重复申请不能取回原令牌。 | 每个对话保留一个独立 UUID，在相关 CLI 和 MCP 调用中始终传入。[对话隔离](bridge/INPUT.zh-CN.md#多个对话共用一个客户端)不能替代独立凭据。 |
| Windows Broker 意外退出 | 启动前设置 `VTB_RECOVERY_MS=300000`，符合条件且存活的 ConPTY 辅助进程最多等待 5 分钟供人接回。 | 在原运行目录用本地操作者身份运行 `vt-bridge recover`，核对来源，再运行 `vt-bridge recover OLD_SESSION_UUID`。新窗口先处于私密状态。[恢复流程](bridge/RECOVERY.zh-CN.md)不会重放命令。 |
| 重启后凭据失效 | 本地操作者用 `grant --managed` 注册持久授权。新 Broker 启动时按原策略重新签发凭据。 | 首次需要换用 [bindingFile](bridge/BINDINGS.zh-CN.md)。固定绑定旧实例的客户端仍会拒绝切换。此功能不负责开机启动。 |
| 窗口没有到前台 | 核对窗口、进程和原标签，等待窗口还原并确认选中，再请求置前。 | Windows 拒绝置前时可以在任务栏闪烁提醒。查看 [focused 和 reason](bridge/VIEWER.zh-CN.md#windows-焦点)，不要把开窗当成置前。 |
| 高速刷屏中多出回车 | 导出文本副本时，可使用 `output UUID --save NEW_FILE --follow --line-endings crlf`。 | [默认导出](bridge/OUTPUT.zh-CN.md#导出-crlf-文本副本)保持 PTY 接收的字节。源程序有意输出的双回车也会被转换。原始证据应保留源端日志。 |
| macOS 启动失败 | 对实际加载的 node-pty 1.1.0 预编译辅助文件检查版本、权限、归属和内容，仅为符合条件的文件补充所有者执行位。 | [适用条件与上游记录](bridge/PTY.zh-CN.md#macos-启动辅助程序)。 |

## 恢复时最重要的三点

1. 进程仍然存活才可能接回。电脑重启、整个进程树被系统回收或辅助进程本身退出后，原来的 PTY 和 SSH 连接都已消失。跨电脑重启的远程任务应事先使用远端持久运行器。
2. 接回后是新的私有运行目录和会话 UUID，旧凭据、租约、屏幕缓存和操作回执不会沿用。程序里可能还有未提交的文字，不要直接回车。先核对状态，按需安全重绘。
3. 只有确认程序已清空敏感画面和历史，才能用 Ctrl+] 再按 P 申请恢复共享。明确交还控制权前，Agent 不会自动接手。

CI 在三个平台运行 `npm run test:bindings`，在 Windows 上额外运行 `npm run test:recovery`。两组用例都会模拟专属测试 Broker 异常退出。自行测试时使用全新的隔离运行目录，避免影响日常会话。

分别核对租约、授权、适配器、精简输出、PTY、Broker 和真实 Windows 桌面套件。把前台请求被拒和标签页选中分开记录。核实恢复后的 PID 和内存标记、无人认领时到期、旧凭据被拒和无重放。macOS 与 Windows 结果分别记录。
