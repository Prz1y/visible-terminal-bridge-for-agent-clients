# Shared Terminal Bridge

Development prototype for sharing a real PTY between human-visible terminals and agent clients. The Windows backend has been exercised on Windows 11. The underlying libraries also target Unix platforms, which need separate end-to-end validation.

```text
Human terminal (attach) ----+
                            |
Agent CLI ------------------+-- Local broker -- PTY -- shell / SSH
                            |
Agent MCP (stdio) ----------+
```

The broker owns the child process and terminal emulator. Detaching a viewer or disconnecting an agent leaves the process running. The headless xterm emulator parses PTY output into screen cells, and the attached human terminal renders those cells with colors and cursor position. Terminal device queries are answered inside the broker, keeping terminal-generated replies separate from human keystrokes.

## Install and run

Use Node.js 20 or newer and npm. Install dependencies in this directory with `npm ci`. The Windows prototype uses the native `node-pty` package and its ConPTY backend. On platforms where npm requires permission for native package installation scripts, review the package and the local npm policy before installation.

Create a shared session from PowerShell:

```powershell
node src/cli.js new --name demo --program powershell.exe -- -NoLogo -NoProfile
node src/cli.js list
```

The local broker starts automatically. In any real terminal window or terminal pane on the same user account, run the following from the `bridge` directory to open the human-visible view:

```powershell
node src/cli.js attach demo
```

The attached terminal shows the actual shared PTY screen. Both the human and agent interact with the same shell, environment, and SSH process. For example, enter `ssh -tt user@host` in this shared shell and type the password manually if needed. Keep the normal host-key validation and the test machine's own authorization rules.

The bottom status bar displays the active input owner, session name, and handoff shortcuts. The viewer reserves one row for it, so full-screen programs and the shell cursor remain within the PTY viewport. Pressing Ctrl+] highlights the available prefix commands.

## Agent CLI

Use the JSON responses to locate the session and obtain an input lease. Use a distinct agent name per client.

```powershell
$lease = (node src/cli.js acquire demo --agent agent-a | ConvertFrom-Json).lease
node src/cli.js line demo --lease $lease --text 'Get-Location'
node src/cli.js read demo
node src/cli.js text demo --lease $lease --text 'Get-Loc'
node src/cli.js key demo --lease $lease tab enter
node src/cli.js release demo --lease $lease
```

Other operations:

- `read demo --since REV` returns changed rows when that revision is cached. `read demo --history 50` includes recent scrollback.
- `wait demo --text TEXT --timeout 10000` waits for literal visible screen text. Use distinctive output text to avoid matching command echo.
- Input operations accept `--expect REV` to reject input if the screen changed after a snapshot.
- `key` supports Enter, Tab, Esc, arrows, navigation and function keys, and Ctrl+A through Ctrl+Z.
- `text --stdin` can receive authorized input from a pipe without placing it in the command-line arguments. Secrets may also be entered directly by the human in the attached terminal.

## Human priority

Viewing the session leaves the current agent lease intact. Whenever actual human input arrives through `attach`, the broker switches the input owner to the human before forwarding the bytes. The former lease becomes invalid, and agents can continue observing the screen. Ownership never interrupts a process that is already running.

The attached user can use these keys:

| Input | Action |
| --- | --- |
| Any ordinary keystroke | Take control and forward the input |
| Ctrl+] then `g` | Grant the session to an agent again |
| Ctrl+] then `t` | Take control without sending a shell keystroke |
| Ctrl+] then `d` | Detach from the session |
| Ctrl+] then Ctrl+] | Send the literal control key |

After the user grants control, an agent obtains a new lease with `acquire`. A stale lease cannot be reused. Multiple agents may inspect a session, and one agent at a time holds an input lease. If several human views are attached, the first viewer controls the PTY window size.

## MCP integration

The official MCP SDK provides an independent stdio adapter for clients that support it. By default it exposes session listing, snapshots, and waits. An operator can explicitly enable creation and input tools in an approved client configuration.

Example local MCP server configuration (adjust the absolute path to the checkout):

```json
{
  "command": "node",
  "args": ["C:/path/to/bridge/src/cli.js", "mcp", "--allow-write", "--agent", "my-agent"]
}
```

When write access is enabled, the tools include `terminal_create`, `terminal_acquire`, `terminal_input`, and `terminal_release`. All of them use the same broker as the CLI and human viewer. Use `terminal_snapshot` or `terminal_wait` to observe the result of submitted input. A client that supports local commands can use the CLI directly without an MCP integration.

For Codex, the development branch's [visible terminal skill](../codex/codex-visible-terminal/SKILL.md) includes managed-session routing and retains the native Codex terminal workflow. This prototype can be invoked through the ordinary CLI or an explicitly configured MCP adapter.

For Google Antigravity, see the [Antigravity integration](../antigravity/README.md) for a portable stdio MCP configuration example, skill, and optional rule built on this bridge.

## Lifetime and permissions

- The broker listens only on a local Windows named pipe or Unix domain socket. Its runtime directory contains an ephemeral authentication token. Use a private runtime directory under your OS user account. `VTB_RUNTIME_DIR` can select an isolated instance for development or testing.
- The broker and PTY inherit the launching user's privileges and request no elevation. Known restricted Codex profiles are rejected. A write-capable MCP integration requires explicit operator configuration and must comply with the client's actual permissions. The bridge must never be used to route around denied sandbox operations.
- The input lease coordinates cooperative clients under the same authorized user. It is not OS-level isolation against arbitrary processes running as that user.
- `close demo` explicitly ends the selected session. `stop` refuses to shut down while any sessions are still running. Exited sessions retain their final screen until the broker stops. Sessions survive client detachments while the broker is alive.

## Prototype boundaries

The viewer renders the live text screen, colors, and cursor. The agent can request bounded scrollback. Mouse interactions, image/graphics protocols, human viewer scrollback navigation, and complete terminal recording are outside this prototype. A `line` response confirms input submission; use a screen marker, command-specific evidence, or the existing test runner for command completion and exit status. Session process exit is reported separately.

Run `npm test` to exercise the real CLI, PTY, attached viewer, input ownership, incremental snapshots, alternate-screen TUI, Windows CMD, stdio MCP, profile checks, and broker shutdown on this host. Tests use an isolated local broker and do not access any remote hardware.
