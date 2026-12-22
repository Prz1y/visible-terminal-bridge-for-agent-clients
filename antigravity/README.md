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
- Use a distinct `--agent` value (for example `antigravity-neon`) so the attached terminal status bar identifies which client holds the lease.
- `--allow-write` exposes creation and input tools (`terminal_create`, `terminal_acquire`, `terminal_input`, `terminal_release`). Omit `--allow-write` for read-only observation (`terminal_list`, `terminal_snapshot`, `terminal_wait`).

### Reload and inspect in Antigravity

- **Antigravity App (2.x)**: Open **Plugins > Installed > MCP Servers** in the left sidebar (switch **Settings > General > Interface Layout** to **Software Engineering** if **MCP Servers** is hidden under Knowledge Work layout). Antigravity also loads newly added stdio entries automatically on the next conversation turn; if it does not appear, use the server action menu to restart or reopen the app.
- **Antigravity CLI**: Run `/mcp` inside the prompt to reload and inspect server status.
- **Tool discovery**: By default Antigravity lazy-loads MCP tool schemas on disk. Verify that the server exposes the expected tools:

| Tool | Role | Requires `--allow-write` |
| --- | --- | --- |
| `terminal_list` | List managed sessions and current owners | No |
| `terminal_snapshot` | Read active screen, cursor, and revision | No |
| `terminal_wait` | Wait for literal screen text without sending input | No |
| `terminal_create` | Start an authorized managed PTY | Yes |
| `terminal_acquire` | Obtain an input lease when available | Yes |
| `terminal_input` | Submit `line`, `text`, or `keys` under a lease | Yes |
| `terminal_release` | Release the lease without stopping the PTY | Yes |

## 2. Install the skill

Copy the `visible-terminal-bridge` folder into your Antigravity skills directory, keeping the folder name:

- **Global**: `~/.gemini/config/skills/visible-terminal-bridge/SKILL.md` (`%USERPROFILE%\.gemini\config\skills\visible-terminal-bridge\SKILL.md` on Windows)
- **Project-scoped**: `<workspace>/.agents/skills/visible-terminal-bridge/SKILL.md`

Antigravity discovers skills in these directories automatically via progressive disclosure.

## 3. Optional default rule

If you want Antigravity to prefer `visible-terminal-bridge` by default for authorized interactive SSH operations on test machines, copy [rules/visible-terminal-bridge.example.md](rules/visible-terminal-bridge.example.md) to `~/.gemini/config/rules/visible-terminal-bridge.md` (or append it to your project `AGENTS.md` / `GEMINI.md`).

## 4. Verify end-to-end

1. Call `terminal_list` from Antigravity to verify connection to the shared broker and read-only visibility of any active sessions.
2. Create a disposable local smoke session with `terminal_create` (for example `name: "antigravity-smoke"`, `program: "powershell.exe"`, `args: ["-NoLogo", "-NoProfile"]` on Windows, or your local shell on Unix).
3. Call `terminal_acquire`, send a benign command via `terminal_input`, wait for its marker with `terminal_wait`, and confirm the screen and PID with `terminal_snapshot`.
4. Optionally open a human viewer in a local terminal to test live ownership handoff:

   ```powershell
   node bridge/src/cli.js attach antigravity-smoke
   ```

   Confirm the status bar shows `Agent (<agent-name>)`. Typing any ordinary key switches control to `Human` and invalidates the agent's lease; pressing `Ctrl+]` then `g` returns control to `Available` so Antigravity can acquire a fresh lease on the same PTY.
5. Call `terminal_release`, and end only the disposable smoke session when finished:

   ```powershell
   node bridge/src/cli.js close antigravity-smoke
   ```

   Do not run `stop` on the shared broker while other active sessions are still needed.

## CLI fallback and boundaries

If MCP is unavailable in a given environment, Antigravity can drive the same broker via `node <checkout>/bridge/src/cli.js` (`list`, `read`, `wait`, `acquire`, `line`, `text`, `key`, `release`). Always respect Antigravity's configured permissions and sandbox boundaries, never use the bridge to bypass denied actions, and keep local paths, active session identifiers, and credentials out of committed files.
