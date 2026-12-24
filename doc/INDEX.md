# VTB documentation

**English** · [简体中文](INDEX.zh-CN.md) · [Project home](../README.md) · [0.3.0 downloads](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.3.0)

Start with the [Windows demo](../README.md#try-it-on-windows-11). It creates a local PowerShell session so you can see a handoff before connecting to any server.

## Versions and upgrades

This documentation follows **VTB 0.3.1 RC.1** (`0.3.1-rc.1`, `dev`). [Build the candidate](bridge/RELEASE.md#build-and-install-as-a-user) in a separate runtime. The downloadable stable release is **0.3.0**. Both use protocol 2. [Check the connected broker's features](bridge/PROTOCOL.md#protocol-2-feature-discovery) before enabling writes.

If several chats share an agent grant, see [per-chat UUIDs](bridge/INPUT.md#sharing-a-client-across-conversations), [optional enforcement](bridge/ACCESS.md#shared-agent-grants) and [creation retries](bridge/INPUT.md#once-per-terminal-creation).

[Changes after RC.3](DEV-AFTER-RC3.md) · [Managed grants](bridge/BINDINGS.md) · [Windows PTY recovery](bridge/RECOVERY.md)

## Choose your task

| Goal | Guide |
| --- | --- |
| Use a terminal, switch control or capture a test log | [Bridge commands and shortcuts](bridge/README.md) |
| Connect Codex | [Installation and first handoff](codex/README.md) · [English skill](../codex/SKILL.md) · [Native terminal](../codex/references/native-terminal.md) |
| Connect Google Antigravity | [MCP configuration](antigravity/README.md) · [English skill](../antigravity/visible-terminal-bridge/SKILL.md) · [Example rule](antigravity/visible-terminal-bridge.example.md) |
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

Run repository examples from the root unless a guide specifies the source `bridge/` directory. The working directory matters for relative paths such as `src/cli.js`. For installed applications use the absolute paths reported by `info` on the correct host.
