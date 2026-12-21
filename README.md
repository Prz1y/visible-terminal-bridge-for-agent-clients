# Visible Terminal Bridge for Agent Clients

Tools for operating real, user-visible terminal sessions from agent clients, including persistent SSH sessions and manual takeover.

## Codex

The [Codex skill](codex/codex-visible-terminal/SKILL.md) uses public Windows console APIs to read and interact with the existing visible Codex Desktop terminal.

### Install

Copy `codex/codex-visible-terminal` into the Codex skills directory, `$CODEX_HOME/skills` (or `~/.codex/skills` when `CODEX_HOME` is unset). Keep the `codex-visible-terminal` directory name.

Invoke `$codex-visible-terminal` to use the visible terminal for authorized interactive SSH and test-machine operations. The skill is discoverable automatically and includes the terminal control helper and operating instructions.

The current helper targets Windows Codex Desktop, uses Python's standard library, and respects the active Codex permission profile and console identity. It preserves the existing terminal session for manual takeover.
