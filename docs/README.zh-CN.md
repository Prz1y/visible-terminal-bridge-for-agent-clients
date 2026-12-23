# VTB 文档中心

[English](README.md) · **简体中文** · [项目首页](../README.zh-CN.md) · [下载 RC.3](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.3.0-rc.3)

第一次使用，可以先跑一遍[首页的 Windows 演示](../README.zh-CN.md#在-windows-11-上试一次)。只用本地 PowerShell 就能体验一次接管和交还，无需连接服务器。

## 开发分支

[RC.3 之后的改动](DEV-AFTER-RC3.zh-CN.md) · [托管授权](bridge/BINDINGS.md) · [Windows PTY 恢复](bridge/RECOVERY.md)

## 你想做什么？

| 目标 | 推荐阅读 |
| --- | --- |
| 开终端、切换控制权、导出测试日志 | [终端操作与快捷键](bridge/README.zh-CN.md) |
| 在 Codex 里使用 | [安装与首次交接](codex/README.zh-CN.md) · [Skill 中文译文](codex/SKILL.zh-CN.md) |
| 在 Google Antigravity 里使用 | [配置 MCP](antigravity/README.zh-CN.md) · [Skill 中文译文](antigravity/SKILL.zh-CN.md) |
| 把其他 Agent 软件接进来 | [选择接口，生成只读或写入配置](AGENT-INTEGRATION.zh-CN.md) |
| 弄懂终端为什么能在不同客户端间交接 | [工作原理与输入流程图](HOW-IT-WORKS.zh-CN.md) |
| 自己开发客户端或终端前端 | [接口对照与验收清单](ADAPTER-REFERENCE.zh-CN.md) · [参考客户端](../bridge/examples/client.mjs) |

## 技术细节

下面的专题文档为英文。想先看中文解释，可以从[工作原理](HOW-IT-WORKS.zh-CN.md)和[适配器开发参考](ADAPTER-REFERENCE.zh-CN.md)开始。

| 主题 | 专题文档 |
| --- | --- |
| 安装与运行 | [打包、升级和验证](bridge/RELEASE.md) · [Broker 启动、资源上限与恢复](bridge/BROKER.md) |
| 身份与隐私 | [角色、授权和撤销](bridge/ACCESS.md) · [私密输入与凭据](bridge/SECRETS.md) |
| 控制权 | [输入仲裁、超时和回执](bridge/INPUT.md) · [原生视图、快捷键和接管设置](bridge/VIEWER.md) |
| 接口与传输 | [CLI 和精简 MCP](bridge/CLIENTS.md) · [协议 2](bridge/PROTOCOL.md) · [OpenSSH 转发](bridge/REMOTE.md) |
| 终端 | [PTY 行为与平台验证](bridge/PTY.md) · [屏幕模型和订阅](bridge/SCREEN.md) |
| 日志与证据 | [输出缓冲和导出](bridge/OUTPUT.md) · [审计和离线回放](bridge/AUDIT.md) |

本文档对应 **0.3.0-rc.3**。没有特别说明时，仓库示例从根目录运行。如果示例使用 `src/cli.js`，请先进入源码的 `bridge/` 目录。使用安装包的客户端应从目标主机的 `info` 结果获取绝对路径。
