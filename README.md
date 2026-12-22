# Visible Terminal Bridge for Agent Clients

[简体中文](README.zh-CN.md) | English

Tools for operating real, user-visible terminal sessions from agent clients, including persistent SSH sessions and manual takeover.

## Shared terminal bridge

The [shared terminal bridge](bridge/README.md) provides managed PTYs, Windows Terminal windows and tabs, a manual viewer, a JSON CLI and a stdio MCP adapter. Discover the instance with `terminal_info` or `node bridge/src/cli.js info`. The broker owns each session and gives human input priority over agent leases.

## Codex

The [Codex skill](codex/SKILL.md) uses public Windows console APIs to read and interact with the existing visible Codex Desktop terminal.

### Install

Copy the contents of `codex/` into `$CODEX_HOME/skills/codex-visible-terminal/` (or `~/.codex/skills/codex-visible-terminal/` when `CODEX_HOME` is unset). Use the `codex-visible-terminal` directory name for the installed skill.

Invoke `$codex-visible-terminal` to use the visible terminal for authorized interactive SSH and test-machine operations. The skill is discoverable automatically and includes the terminal control helper and operating instructions.

The current helper targets Windows Codex Desktop, uses Python's standard library, and respects the active Codex permission profile and console identity. It preserves the existing terminal session for manual takeover.

## Antigravity

The [Antigravity integration](antigravity/README.md) connects Google Antigravity (App, IDE, or CLI) to the shared [bridge](bridge/README.md) over local stdio MCP and includes a portable [skill](antigravity/visible-terminal-bridge/SKILL.md), an [MCP configuration example](antigravity/mcp_config.example.json), and an optional [default rule example](antigravity/rules/visible-terminal-bridge.example.md).

### Install

1. Install bridge dependencies in `bridge/` with `npm ci`.
2. Merge `antigravity/mcp_config.example.json` into `~/.gemini/config/mcp_config.json` with your local path to `bridge/src/cli.js`.
3. Copy `antigravity/visible-terminal-bridge` into `~/.gemini/config/skills/` (or `<workspace>/.agents/skills/`).
