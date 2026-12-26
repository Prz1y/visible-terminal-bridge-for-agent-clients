# VTB documentation

**English** · [简体中文](INDEX.zh-CN.md) · [Project home](../README.md) · [0.4.0 downloads](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.4.0)

This is the **0.5.0-dev.0** guide for Protocol 3. Using the installed **0.4.0** release? Follow the [Protocol 2 documentation](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/v0.4.0/doc/INDEX.md) for that version.

## First session

- [Windows 11](../README.md#try-it-on-windows-11) · [Linux and macOS](bridge/README.md#unix-quick-start) · [Browse sessions with vtbtui](bridge/README.md#session-manager)
- [SIT lab guide](bridge/SIT.md) · [SSH](bridge/SIT.md#ssh-to-a-test-host) · [Serial loopback without a board](bridge/SIT.md#try-a-loopback-without-a-board) · [BMC SOL](bridge/SIT.md#bmc-serial-over-lan)

## Choose your task

| Goal | Guide |
| --- | --- |
| Take control or watch without typing | [Window actions and shortcuts](bridge/README.md#takeover-and-handoff) · [Wheel history](bridge/VIEWER.md#wheel-history) |
| Check a single command or follow a boot log | [Command receipts and guided replies](bridge/CLIENTS.md#command-receipts-and-guided-replies) · [Continuous terminal export](bridge/OUTPUT.md#drain-a-long-stream-locally) |
| Connect Codex | [Installation and first handoff](codex/README.md) · [English skill](../codex/SKILL.md) · [Native terminal](../codex/references/native-terminal.md) |
| Connect Google Antigravity | [MCP configuration](antigravity/README.md) · [English skill](../antigravity/visible-terminal-bridge/SKILL.md) · [Example rule](antigravity/visible-terminal-bridge.example.md) |
| Connect another agent | [Choose an interface and generate a scoped configuration](AGENT-INTEGRATION.md) |
| Understand the architecture | [Trace a command from the agent to the PTY](HOW-IT-WORKS.md) |
| Build a client or frontend | [Operation map and acceptance checklist](ADAPTER-REFERENCE.md) · [Reference client](../bridge/examples/client.mjs) |

## Versions and upgrades

Build [from source](bridge/RELEASE.md#build-and-install-as-a-user) in a separate directory and keep matching clients, broker and viewer together. Start with [managed grants](bridge/BINDINGS.md) for long-lived clients. [Windows PTY recovery](bridge/RECOVERY.md) covers surviving helpers after a crash. [RC.3 to 0.3.0](DEV-AFTER-RC3.md) is an archived migration note.

For several chats in one agent application, see [per-chat UUIDs](bridge/INPUT.md#sharing-a-client-across-conversations), [optional enforcement](bridge/ACCESS.md#shared-agent-grants) and [creation retries](bridge/INPUT.md#once-per-terminal-creation).

## Technical guides

| Area | Details |
| --- | --- |
| Installation | [Package, upgrade and verification](bridge/RELEASE.md) · [Broker startup, limits and recovery](bridge/BROKER.md) |
| Identity | [Roles, grants and revocation](bridge/ACCESS.md) · [Private input and secrets](bridge/SECRETS.md) |
| Control | [Input arbitration, deadlines and receipts](bridge/INPUT.md) · [Native views, hotkeys and takeover](bridge/VIEWER.md) |
| Interfaces | [CLI and compact MCP](bridge/CLIENTS.md) · [Protocol 3](bridge/PROTOCOL.md) · [OpenSSH relay](bridge/REMOTE.md) |
| Terminal | [PTY behavior and platform tests](bridge/PTY.md) · [Screen model and subscriptions](bridge/SCREEN.md) |
| Evidence | [Output buffer and export](bridge/OUTPUT.md) · [Audit and offline playback](bridge/AUDIT.md) |

Run repository examples from the root unless a guide specifies the source `bridge/` directory. The working directory matters for relative paths such as `src/cli.js`. For installed applications use the absolute paths reported by `info` on the correct host.
