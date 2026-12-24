# VTB 文档中心

[English](INDEX.md) · **简体中文** · [项目首页](README.zh-CN.md) · [下载 0.3.0](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.3.0)

第一次使用，可以先跑一遍[首页的 Windows 演示](README.zh-CN.md#在-windows-11-上试一次)。只用本地 PowerShell 就能体验一次接管和交还，无需连接服务器。

## 版本与升级

本文档对应 `dev` 分支的 **VTB 0.3.1 RC.1**（`0.3.1-rc.1`）。[从源码构建候选版](bridge/RELEASE.zh-CN.md#以普通用户构建并安装)时请使用独立运行目录。可下载的稳定版为 **0.3.0**。两者都使用协议 2，写入前请[检查当前 Broker 公布的特性](bridge/PROTOCOL.zh-CN.md#协议-2-特性发现)。

多个对话共用一份 Agent 授权时，参见[对话 UUID](bridge/INPUT.zh-CN.md#多个对话共用一个客户端)、[可选的强制检查](bridge/ACCESS.zh-CN.md#多个对话共用一份授权)和[创建重试](bridge/INPUT.zh-CN.md#每次创建只启动一个终端)。

[RC.3 之后的改动](DEV-AFTER-RC3.zh-CN.md) · [托管授权](bridge/BINDINGS.zh-CN.md) · [Windows PTY 恢复](bridge/RECOVERY.zh-CN.md)

## 你想做什么？

| 目标 | 推荐阅读 |
| --- | --- |
| 开终端、切换控制权、导出测试日志 | [终端操作与快捷键](bridge/README.zh-CN.md) |
| 在 Codex 里使用 | [安装与首次交接](codex/README.zh-CN.md) · [Skill 中文译文](codex/SKILL.zh-CN.md) · [原生终端](codex/native-terminal.zh-CN.md) |
| 在 Google Antigravity 里使用 | [配置 MCP](antigravity/README.zh-CN.md) · [Skill 中文译文](antigravity/SKILL.zh-CN.md) · [规则示例](antigravity/visible-terminal-bridge.example.zh-CN.md) |
| 把其他 Agent 软件接进来 | [选择接口，生成只读或写入配置](AGENT-INTEGRATION.zh-CN.md) |
| 弄懂终端为什么能在不同客户端间交接 | [工作原理与输入流程图](HOW-IT-WORKS.zh-CN.md) |
| 自己开发客户端或终端前端 | [接口对照与验收清单](ADAPTER-REFERENCE.zh-CN.md) · [参考客户端](../bridge/examples/client.mjs) |

## 技术细节

| 主题 | 专题文档 |
| --- | --- |
| 安装与运行 | [打包、升级和验证](bridge/RELEASE.zh-CN.md) · [Broker 启动、资源上限与恢复](bridge/BROKER.zh-CN.md) |
| 身份与隐私 | [角色、授权和撤销](bridge/ACCESS.zh-CN.md) · [私密输入与凭据](bridge/SECRETS.zh-CN.md) |
| 控制权 | [输入仲裁、超时和回执](bridge/INPUT.zh-CN.md) · [原生视图、快捷键和接管设置](bridge/VIEWER.zh-CN.md) |
| 接口与传输 | [CLI 和精简 MCP](bridge/CLIENTS.zh-CN.md) · [协议 2](bridge/PROTOCOL.zh-CN.md) · [OpenSSH 转发](bridge/REMOTE.zh-CN.md) |
| 终端 | [PTY 行为与平台验证](bridge/PTY.zh-CN.md) · [屏幕模型和订阅](bridge/SCREEN.zh-CN.md) |
| 日志与证据 | [输出缓冲和导出](bridge/OUTPUT.zh-CN.md) · [审计和离线回放](bridge/AUDIT.zh-CN.md) |

没有特别说明时，仓库示例从根目录运行。如果示例使用 `src/cli.js`，请先进入源码的 `bridge/` 目录。使用安装包的客户端应从目标主机的 `info` 结果获取绝对路径。
