# VTB 文档中心

[English](INDEX.md) · **简体中文** · [项目首页](README.zh-CN.md) · [下载 0.4.0](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.4.0)

本页对应 **0.5.0-dev.0 开发版，协议 3**。如果你安装的是 **0.4.0 正式版**，请使用[协议 2 的配套文档](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/v0.4.0/doc/INDEX.zh-CN.md)。

## 第一次使用

- [Windows 11 演示](README.zh-CN.md#在-windows-11-上试一次) · [Linux 和 macOS](bridge/README.zh-CN.md#在-linux-和-macos-上试用) · [用 vtbtui 管理会话](bridge/README.zh-CN.md#会话管理器)
- [SIT 现场指南](bridge/SIT.zh-CN.md) · [SSH 连接测试机](bridge/SIT.zh-CN.md#通过-ssh-连接测试机) · [无板卡串口回环](bridge/SIT.zh-CN.md#没有板卡也能试的回环练习) · [BMC SOL](bridge/SIT.zh-CN.md#bmc-串口重定向sol)

## 你想做什么？

| 目标 | 推荐阅读 |
| --- | --- |
| 接管终端或只读旁观 | [窗口和快捷键](bridge/README.zh-CN.md#接管与交还) · [滚轮回看](bridge/VIEWER.zh-CN.md#滚轮回看) |
| 确认一条命令的结果，或保留开机日志 | [命令回执与引导应答](bridge/CLIENTS.zh-CN.md#命令回执与引导应答) · [连续导出终端输出](bridge/OUTPUT.zh-CN.md#连续保存到本地) |
| 在 Codex 里使用 | [安装与首次交接](codex/README.zh-CN.md) · [Skill 中文译文](codex/SKILL.zh-CN.md) · [原生终端](codex/native-terminal.zh-CN.md) |
| 在 Google Antigravity 里使用 | [配置 MCP](antigravity/README.zh-CN.md) · [Skill 中文译文](antigravity/SKILL.zh-CN.md) · [规则示例](antigravity/visible-terminal-bridge.example.zh-CN.md) |
| 把其他 Agent 软件接进来 | [选择接口，生成只读或写入配置](AGENT-INTEGRATION.zh-CN.md) |
| 弄懂终端为什么能在不同客户端间交接 | [工作原理与输入流程图](HOW-IT-WORKS.zh-CN.md) |
| 自己开发客户端或终端前端 | [接口对照与验收清单](ADAPTER-REFERENCE.zh-CN.md) · [参考客户端](../bridge/examples/client.mjs) |

## 版本与升级

[从源码构建](bridge/RELEASE.zh-CN.md#以普通用户构建并安装)时选用独立目录，保持 Broker、客户端和查看器版本一致。长期使用可以配置[托管授权](bridge/BINDINGS.zh-CN.md)。Broker 意外退出后，辅助进程仍存活时参看 [Windows PTY 恢复](bridge/RECOVERY.zh-CN.md)。[从 RC.3 到 0.3.0](DEV-AFTER-RC3.zh-CN.md) 仅供旧版迁移时查阅。

多个对话共用一份 Agent 授权时，参见[对话 UUID](bridge/INPUT.zh-CN.md#多个对话共用一个客户端)、[可选的强制检查](bridge/ACCESS.zh-CN.md#多个对话共用一份授权)和[创建重试](bridge/INPUT.zh-CN.md#每次创建只启动一个终端)。

## 技术细节

| 主题 | 专题文档 |
| --- | --- |
| 安装与运行 | [打包、升级和验证](bridge/RELEASE.zh-CN.md) · [Broker 启动、资源上限与恢复](bridge/BROKER.zh-CN.md) |
| 身份与隐私 | [角色、授权和撤销](bridge/ACCESS.zh-CN.md) · [私密输入与凭据](bridge/SECRETS.zh-CN.md) |
| 控制权 | [输入仲裁、超时和回执](bridge/INPUT.zh-CN.md) · [原生视图、快捷键和接管设置](bridge/VIEWER.zh-CN.md) |
| 接口与传输 | [CLI 和精简 MCP](bridge/CLIENTS.zh-CN.md) · [协议 3](bridge/PROTOCOL.zh-CN.md) · [OpenSSH 转发](bridge/REMOTE.zh-CN.md) |
| 终端 | [PTY 行为与平台验证](bridge/PTY.zh-CN.md) · [屏幕模型和订阅](bridge/SCREEN.zh-CN.md) |
| 日志与证据 | [输出缓冲和导出](bridge/OUTPUT.zh-CN.md) · [审计和离线回放](bridge/AUDIT.zh-CN.md) |

没有特别说明时，仓库示例从根目录运行。如果示例使用 `src/cli.js`，请先进入源码的 `bridge/` 目录。使用安装包的客户端应从目标主机的 `info` 结果获取绝对路径。
