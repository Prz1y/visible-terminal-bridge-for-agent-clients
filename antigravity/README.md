# Antigravity Integration

Portable client configuration and skill for connecting Google Antigravity (App, IDE, or CLI) to the shared [Visible Terminal Bridge](../bridge/README.md). Antigravity, Codex, other MCP/CLI clients, and a human-visible terminal share the same managed PTY through the local broker while preserving human-priority input ownership.

## Layout

- `mcp_config.example.json`: Portable stdio MCP server entry to merge into Antigravity's `mcp_config.json`.
- `visible-terminal-bridge/SKILL.md`: Antigravity skill teaching session discovery, lease lifecycle, and human handoff.
- `rules/visible-terminal-bridge.example.md`: Optional rule snippet if you want the bridge selected by default for authorized interactive SSH operations.

## Prerequisites

1. Install bridge dependencies once in `../bridge` with Node.js 20+:

   ```powershell
   cd bridge
   npm ci
   node src/cli.js --help
   ```

2. Run Antigravity and the bridge under the same OS user account and default runtime directory so all clients connect to the same local broker. Do not set a separate `VTB_RUNTIME_DIR` unless you intentionally want an isolated broker.

## 1. Register the local stdio MCP server

Back up your existing global Antigravity MCP configuration (`~/.gemini/config/mcp_config.json`, or `%USERPROFILE%\.gemini\config\mcp_config.json` on Windows) and merge the `visible-terminal-bridge` entry from [mcp_config.example.json](mcp_config.example.json) into its existing `mcpServers` object. Preserve all existing servers and settings.

Replace the placeholder path with the absolute path to your local `bridge/src/cli.js`:

```json
{
  "mcpServers": {
    "visible-terminal-bridge": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\path\\to\\visible-terminal-bridge-for-agent-clients\\bridge\\src\\cli.js",
        "mcp",
        "--compact",
        "--allow-write",
        "--agent",
        "antigravity"
      ]
    }
  }
}
```

Notes:

- On Windows, using the full path to `node.exe` avoids `PATH` resolution issues in GUI-launched Antigravity processes. On macOS/Linux, use `node` or the full path to your Node.js binary.
- Use a distinct `--agent` value (for example `antigravity`) so the attached terminal status bar identifies which client holds the lease.
- Omit `--allow-write` for read-only discovery and observation. Enable it only for approved creation, input and lifecycle operations.

### Reload and inspect in Antigravity

- **Antigravity App (2.x)**: Open **Plugins > Installed > MCP Servers** in the left sidebar (switch **Settings > General > Interface Layout** to **Software Engineering** if **MCP Servers** is hidden under Knowledge Work layout). Antigravity also loads newly added stdio entries automatically on the next conversation turn; if it does not appear, use the server action menu to restart or reopen the app.
- **Antigravity CLI**: Run `/mcp` inside the prompt to reload and inspect server status.
- **Tool discovery**: By default Antigravity lazy-loads MCP tool schemas on disk. Verify that the server exposes the expected tools:

| Tool | Role | Requires `--allow-write` |
| --- | --- | --- |
| `terminal_info` | Discover runtime, capabilities and Node/CLI paths | No |
| `terminal_list` | List sessions, owners and views, optionally filtered by status | No |
| `terminal_snapshot` | Read active screen, cursor, and revision | No |
| `terminal_wait` | Wait for literal screen text without sending input | No |
| `terminal_events` | Read the current grid or wait for one screen or control change | No |
| `terminal_operation_status` | Look up an input operation UUID on its exact session | No |
| `terminal_secret_status` | Check an authorized reference and its expiry | No |
| `terminal_logs` | Page through authorized audit metadata | No |
| `terminal_output` | Page through [captured output](../bridge/OUTPUT.md) on an exact session UUID. Check gaps. | No |
| `terminal_replay` | Retrieve an authorized recording page for offline playback | No |
| `terminal_create` | Start an authorized PTY, optionally with `envRefs` | Yes |
| `terminal_attach` | Open a verified Windows Terminal view or tab | Yes |
| `terminal_focus` | Request and check focus by view ID | Yes |
| `terminal_close_view` | Detach one viewer while retaining the PTY | Yes |
| `terminal_acquire` | Obtain an input lease when available | Yes |
| `terminal_renew` | Renew the current lease for its control generation | Yes |
| `terminal_input` | Submit `line`, `text`, or `keys` with optional `observe` | Yes |
| `terminal_release` | Release the lease without stopping the PTY | Yes |
| `terminal_close` | End an explicitly authorized PTY under its current lease | Yes |
| `terminal_forget` | Discard a selected exited session after evidence collection | Yes |

## 2. Install the skill

Copy the `visible-terminal-bridge` folder into your Antigravity skills directory, keeping the folder name:

- **Global**: `~/.gemini/config/skills/visible-terminal-bridge/SKILL.md` (`%USERPROFILE%\.gemini\config\skills\visible-terminal-bridge\SKILL.md` on Windows)
- **Project-scoped**: `<workspace>/.agents/skills/visible-terminal-bridge/SKILL.md`

Antigravity discovers skills in these directories automatically via progressive disclosure.

## 3. Optional default rule

If you want Antigravity to prefer `visible-terminal-bridge` by default for authorized interactive SSH operations on test machines, copy [rules/visible-terminal-bridge.example.md](rules/visible-terminal-bridge.example.md) to `~/.gemini/config/rules/visible-terminal-bridge.md` (or append it to your project `AGENTS.md` / `GEMINI.md`).

## 4. Verify end-to-end

1. Call `terminal_info` from Antigravity. Check `runtimeId`, `brokerRunning` and `writeEnabled`. Use `terminal_list` with `{"status":"active"}` for normal selection.
2. Create a disposable local smoke session with `terminal_create` (for example `name: "antigravity-smoke"`, `program: "powershell.exe"`, `args: ["-NoLogo", "-NoProfile"]` on Windows, or your local shell on Unix).
3. Call `terminal_acquire` and submit a benign command with `terminal_input`. For PowerShell use `line` set to `Write-Output ('AGY_'+'READY')` and `observe` set to `{"text":"AGY_READY"}`. Confirm `reason=matched`, the output and the PID in `snapshot`.
4. Call `terminal_attach` for the session. Verify `state=attached`, then `terminal_focus` by `viewId`. Confirm the status bar shows `AGENT antigravity` for the assigned client name. Typing a key in that view switches the bar to `YOU` and revokes its lease. Press `Ctrl+]` then `g` to grant control and acquire a fresh lease.
5. Detach the viewer with `terminal_close_view` and verify the PTY PID and lease persist. Release the lease to leave the session running. To end an explicitly authorized disposable session, keep its valid lease and pass it to `terminal_close` with the exact session UUID and `confirm: true`. Verify `status=exited` before `terminal_forget`. Leave shared brokers running.

Read the [shared client workflow](../bridge/CLIENTS.md) for lease renewal, operation status and bounded observations. The [SSH relay](../bridge/REMOTE.md) uses target-side paths in discovery.

## CLI fallback and boundaries

Use `nodePath`, `cliPath` and `runtimeDirectory` from `terminal_info`. Without MCP, use `vt-bridge info` if installed or `node <checkout>/bridge/src/cli.js info`. Never enumerate process command lines. If the client reclaims jobs, start the broker in an approved persistent operator terminal with `start --foreground` and use the broker's `open` command. Manual `attach SESSION` remains available in an interactive terminal.

Respect Antigravity's permissions and sandbox. Keep credentials out of MCP, arguments and shell history. See the [bridge guide](../bridge/README.md) for one-use environment references, observation limits and viewer failure states.
