# VTB documentation

**English** · [简体中文](README.zh-CN.md) · [Project home](../README.md) · [RC.3 downloads](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.3.0-rc.3)

Start with the [Windows demo](../README.md#try-it-on-windows-11). It creates a local PowerShell session so you can see a handoff before connecting to any server.

## Development branch

[Changes after RC.3](DEV-AFTER-RC3.md) · [Managed grants](bridge/BINDINGS.md) · [Windows PTY recovery](bridge/RECOVERY.md)

## Choose your task

| Goal | Guide |
| --- | --- |
| Use a terminal, switch control or capture a test log | [Bridge commands and shortcuts](bridge/README.md) |
| Connect Codex | [Installation and first handoff](codex/README.md) · [English skill](../codex/SKILL.md) |
| Connect Google Antigravity | [MCP configuration](antigravity/README.md) · [English skill](../antigravity/visible-terminal-bridge/SKILL.md) |
| Connect another agent | [Choose an interface and generate a scoped configuration](AGENT-INTEGRATION.md) |
| Understand the architecture | [Trace a command from the agent to the PTY](HOW-IT-WORKS.md) |
| Build a client or frontend | [Operation map and acceptance checklist](ADAPTER-REFERENCE.md) · [Reference client](../bridge/examples/client.mjs) |

## Technical guides

| Area | Details |
| --- | --- |
| Installation | [Package, upgrade and verification](bridge/RELEASE.md) · [Broker startup, limits and recovery](bridge/BROKER.md) |
| Identity | [Roles, grants and revocation](bridge/ACCESS.md) · [Private input and secrets](bridge/SECRETS.md) |
| Control | [Input arbitration, deadlines and receipts](bridge/INPUT.md) · [Native views, hotkeys and takeover](bridge/VIEWER.md) |
| Interfaces | [CLI and compact MCP](bridge/CLIENTS.md) · [Protocol 2](bridge/PROTOCOL.md) · [OpenSSH relay](bridge/REMOTE.md) |
| Terminal | [PTY behavior and platform tests](bridge/PTY.md) · [Screen model and subscriptions](bridge/SCREEN.md) |
| Evidence | [Output buffer and export](bridge/OUTPUT.md) · [Audit and offline playback](bridge/AUDIT.md) |

These guides describe **0.3.0-rc.3**. Run repository examples from the root unless a guide specifies the source `bridge/` directory. The working directory matters for relative paths such as `src/cli.js`. For installed applications use the absolute paths reported by `info` on the correct host.
