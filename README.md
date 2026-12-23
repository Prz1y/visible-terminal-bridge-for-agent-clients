# Visible Terminal Bridge for Agent Clients

[简体中文](README.zh-CN.md) | English

Share a single real, user-visible terminal session between a human operator and multiple agent clients (such as Codex, Google Antigravity, and other CLI / MCP clients), with persistent SSH sessions, live viewing, instant manual takeover, and lossless handoff.

> **Candidate `0.3.0-rc.3`** uses protocol 2. Windows 11 is the local acceptance platform. Linux and macOS require independent native validation. Check [the broker upgrade procedure](bridge/BROKER.md) before switching versions.

- [Agent workflow](bridge/CLIENTS.md) · [SSH relay](bridge/REMOTE.md) · [Installation and conformance](bridge/RELEASE.md)

---

## 1. What Problem Does It Solve?

When an AI agent operates remote servers or runs tests for you, three problems come up right away:

1. **You cannot see what is happening**: An agent's shell tool usually runs inside an invisible background PTY, hiding live output and interactive UIs (such as `vim`, installers, or debuggers).
2. **Hard to step in and collaborate**: When you need to type a password, confirm a prompt, or troubleshoot interactively, you cannot type into the agent's SSH session directly and end up opening a separate connection.
3. **Input collisions and dropped sessions**: Multiple agents—or a human and an agent—typing into the same terminal can step on each other; closing a viewer window or disconnecting a client can accidentally kill a running SSH session or test job.

**What the experience looks like:**

- An agent opens a real terminal window you can see, connects to a test machine, or runs an interactive test.
- While you simply watch, the screen updates live and the bottom status bar shows blue `AGENT codex`. Passive viewing **never** steals the agent's lease.
- In an interactive viewer, typing takes over from the agent. For a sensitive prompt press `Ctrl+] p` first, wait for private mode confirmation, and check that the program has disabled echo. See [private interaction](bridge/SECRETS.md) for the conditions to resume sharing.
- When you are done, press `Ctrl+]` then `g`. The status bar turns yellow `AVAILABLE`, and an agent can acquire a fresh lease, read the latest screen, and resume inside the exact same shell and SSH connection.
- Even if you detach the window—or an agent client exits—the underlying PTY process and any running job keep running.

### How It Works

```text
Human visible terminal (attach / Windows Terminal) ----+
                                                       |
Agent CLI (node src/cli.js) ---------------------------+-- Local broker -- Real PTY -- Shell / SSH
                                                       |    (built-in @xterm/headless)
Agent MCP (stdio) -------------------------------------+
```

Three core design choices make this reliable:

- **The local broker owns the PTY**: The child shell or SSH process is managed by a local `broker` process. Human viewers and agent clients merely connect to it; detaching or disconnecting any client leaves the underlying process alive.
- **Built-in headless terminal emulator**: The `broker` parses raw PTY output into screen cells (characters, colors, text styles, and cursor position) via `@xterm/headless`. Human terminals render those parsed cells, while terminal device queries (such as cursor position queries) are answered inside the broker—preventing terminal-generated replies from looking like human keystrokes.
- **Lease arbitration with human priority**: At most one agent holds an input lease (a one-time UUID) per session at a time, while other agents and humans can observe read-only. Any ordinary human keystroke revokes the current agent lease before forwarding bytes to the PTY.

---

## 2. Core Features and Typical Workflows

| Scenario | How the Bridge Helps |
| --- | --- |
| **Shared persistent SSH sessions** | Run `ssh -tt user@host` inside the shared terminal, keeping normal host-key verification and manual password entry (or SSH keys). The human and agents then share that exact shell, environment, and SSH connection. |
| **Interactive testing and full-screen TUIs** | Supports both ordinary shells and alternate-screen TUIs (arrows, `tab`, `esc`, `ctrl-c`, `F1`–`F12`, etc.). A dedicated 1-row bottom status bar stays outside the PTY viewport, so it never overlaps shell/TUI cursors or pollutes agent snapshots. |
| **Instant manual takeover and handoff** | Viewing leaves the active agent lease intact; terminal focus events are filtered out; typing takes control immediately without interrupting running commands; `Ctrl+] g` hands control back. |
| **Multi-terminal / multi-agent collaboration** | Each session has its own name, UUID, PTY, and input lease. One session can be viewed from multiple windows or tabs (such as multiple Windows Terminal views), and observed by multiple read-only agents while one agent holds the lease. |
| **One-use secret environment injection** | When launching a trusted new program (such as `ipmitool -E sol activate`), register a one-use reference over a local pipe with `secret --stdin` instead of putting passwords in command arguments, MCP parameters, shell history, or logs. |
| **Built-in observation and receipts** | Input commands can wait in one call for screen changes, literal markers, quiet intervals after change, or process exit—returning a full snapshot and reason, paired with `--expect` optimistic concurrency checks. |

---

## 3. Requirements and Quick Start

### Requirements

- **Node.js 20 or newer** and **npm** (`bridge/package.json` requires `"node": ">=20"`).
- **Windows Terminal** (optional): Only needed on Windows to launch dedicated windows or tabs (`open` / `terminal_attach`) via `%LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe`. Without it, manual `attach` still works in any interactive terminal.
- **Python 3 (standard library only)** (optional): Only needed if you use `codex/scripts/terminal.py` to operate the native Windows Codex Desktop terminal directly.

### 1. Install Dependencies

```powershell
git clone https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients.git
cd visible-terminal-bridge-for-agent-clients/bridge
npm ci
```

Notes:

- Review native dependency installation scripts (`node-pty`) according to your local npm policy.
- On Windows, the bridge enables `node-pty`'s `useConptyDll` option (marked experimental upstream) so PTYs close by handle and avoid the default backend's delayed console enumeration and numeric PID fallback.
- `bridge/package.json` declares an optional `vt-bridge` executable (`bin`). You may create a local approved shim if desired; no global installation is required.

### 2. Quick Start (Windows PowerShell)

Run the following steps directly inside `bridge/`:

```powershell
# 1) Inspect the bridge instance (does not start a broker when offline)
node src/cli.js info

# 2) Create a shared session named "demo" (auto-starts the local broker if needed)
#    The PTY starts headless (no visible window yet)
$session = node src/cli.js new --name demo --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json

# 3) List active sessions
node src/cli.js list --status active
```

Next, open a visible terminal (**choose either option**):

- **Option A (Recommended on Windows: launch a Windows Terminal window)**:

  ```powershell
  $view = node src/cli.js open $session.id | ConvertFrom-Json
  if ($view.state -ne 'attached') { throw $view.reason }
  ```

- **Option B (Manual attach in any interactive terminal)**: Open another interactive terminal under the same OS user account, `cd` to `bridge/`, and run:

  ```powershell
  node src/cli.js attach demo
  ```

You now see the shared PTY screen and bottom status bar. Try operating from the agent side:

```powershell
# 4) Acquire an input lease (use a distinct --agent name so the status bar identifies it)
$lease = (node src/cli.js acquire demo --agent agent-a | ConvertFrom-Json).lease

# 5) Run a command and wait for a unique marker (string concatenation avoids matching command echo)
$lease | node src/cli.js line demo --lease-stdin --text "Get-Location; Write-Output ('DEMO_'+'DONE')" --until DEMO_DONE

# 6) Read the screen, type partial text, press keys, and release the lease
node src/cli.js read demo
$lease | node src/cli.js text demo --lease-stdin --text 'Get-Loc'
$lease | node src/cli.js key demo --lease-stdin tab enter
$lease | node src/cli.js release demo --lease-stdin
```

Try human interaction inside the visible window:

1. Type a few characters (for example `ssh -tt user@host`): the status bar switches immediately to green `YOU` and invalidates the old `$lease`.
2. Press `Ctrl+]` then `g`: the status bar switches back to yellow `AVAILABLE`; an agent must call `acquire` again to obtain a fresh lease.
3. Press `Ctrl+]` then `d`: detaches only your viewer window while `demo` and its processes keep running.

When finished with the demo session, clean up explicitly:

```powershell
# 7) Close the session (accepts name or UUID), forget the exited record by exact UUID, then stop the broker
node src/cli.js close $session.id
node src/cli.js forget $session.id
node src/cli.js stop
```

> **Unix / macOS note**: Replace `--program` with your local shell (or omit it to default to `$SHELL` or `/bin/sh`) and use Option B (`node src/cli.js attach demo`). Unix end-to-end validation is still pending; see Section 7.

### Discovery and Persistent Broker Tip

- `node src/cli.js info` and MCP `terminal_info` report version, platform, paths, capabilities, `runtimeId`, `brokerInstanceId`, `brokerRunning` and `health`. MCP adds `writeEnabled`. Discovery never exposes a token or starts a broker. See [startup, retention and recovery](bridge/BROKER.md).
- Every human viewer and agent client sharing a session must run under the **same OS user account** and the **same `VTB_RUNTIME_DIR`** (or the default private runtime directory).
- If a short-lived client environment reclaims child processes when a command exits (which could also terminate an auto-started broker), start the broker first in an approved persistent operator terminal and keep it open:

  ```powershell
  node src/cli.js start --foreground
  ```

  The bridge never attempts elevation, sandbox bypass, or job breakaway.

---

## 4. Client Integrations

The repository is organized into three layers:

- `bridge/`: The shared terminal bridge itself (broker, JSON CLI, human viewer, and stdio MCP adapter).
- `codex/`: The Codex skill (includes both shared-bridge routing instructions and the Windows Codex Desktop native console helper).
- `antigravity/`: Portable MCP configuration example, skill, and optional default rule for Google Antigravity (App, IDE, and CLI).

### 4.1 Codex

Codex supports two workflows (both can coexist):

1. **Shared terminal bridge (recommended for multi-client collaboration, managed sessions, and human handoff)**: Call `node <path-to-bridge>/src/cli.js` directly via CLI or register the stdio MCP adapter shown in Section 4.3. [codex/SKILL.md](codex/SKILL.md) already includes discovery, lease, and handoff rules for the bridge.
2. **Native Codex Desktop terminal helper (Windows only)**: [codex/scripts/terminal.py](codex/scripts/terminal.py) uses only Python's standard library and public Windows console APIs to read and interact with the existing visible Codex Desktop terminal while preserving manual takeover.

**Install the Codex skill:**

Copy the **contents** of `codex/` into `$CODEX_HOME/skills/codex-visible-terminal/` (or `~/.codex/skills/codex-visible-terminal/` when `CODEX_HOME` is unset). Keep the `codex-visible-terminal` directory name.

Invoke `$codex-visible-terminal` in Codex. The native `terminal.py` helper verifies the active Codex permission profile (`CODEX_PERMISSION_PROFILE` must be `danger-full-access`), parent desktop process identity, Windows session ID, user SID, and token integrity level, and requests no elevation.

See [codex/SKILL.md](codex/SKILL.md) for full details.

### 4.2 Google Antigravity (App / IDE / CLI)

See [antigravity/README.md](antigravity/README.md) for full step-by-step instructions. Setup takes three steps:

1. **Install bridge dependencies**: Run `npm ci` in `bridge/` and verify `node src/cli.js --help`. Run Antigravity and the bridge under the same OS user account and default runtime directory (do not set separate `VTB_RUNTIME_DIR` values unless isolation is intentional).

2. **Merge the local stdio MCP server**: Back up your existing `~/.gemini/config/mcp_config.json` (`%USERPROFILE%\.gemini\config\mcp_config.json` on Windows), then merge the `visible-terminal-bridge` entry from [antigravity/mcp_config.example.json](antigravity/mcp_config.example.json) into its existing `mcpServers` object while keeping all existing servers.

   On Windows, using the full path to `node.exe` is recommended (replace the placeholder checkout path with your actual path):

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

   - On macOS / Linux, set `command` to `"node"` (or the full Node.js binary path) and update `args[0]` accordingly.
   - Using the full `node.exe` path on Windows avoids `PATH` issues in GUI-launched Antigravity processes.
   - Use a distinct `--agent` name per client so the bottom status bar clearly identifies the active lease holder.
   - Omit `--allow-write` for read-only discovery and observation.

3. **Install the skill (and optional default rule)**:
   - Copy the `antigravity/visible-terminal-bridge` folder into `~/.gemini/config/skills/visible-terminal-bridge/` (`%USERPROFILE%\.gemini\config\skills\visible-terminal-bridge\` on Windows) or project-scoped `<workspace>/.agents/skills/visible-terminal-bridge/`.
   - Optional: To prefer this bridge by default for authorized interactive SSH tasks, copy [antigravity/rules/visible-terminal-bridge.example.md](antigravity/rules/visible-terminal-bridge.example.md) to `~/.gemini/config/rules/visible-terminal-bridge.md` (or append it to your project `AGENTS.md` / `GEMINI.md`).

**Reload and verify:**

- **Antigravity App (2.x)**: Check **Plugins > Installed > MCP Servers** in the left sidebar (if hidden under Knowledge Work layout, switch **Settings > General > Interface Layout** to **Software Engineering**). Newly added stdio servers usually load automatically on the next conversation turn; otherwise restart from the server menu or reopen the app.
- **Antigravity CLI**: Run `/mcp` at the prompt to reload and inspect status.
- **End-to-end check**: Call `terminal_info` (`runtimeId`, `brokerRunning`, `writeEnabled`) → create a disposable session with `terminal_create` → `terminal_acquire` → run a benign command via `terminal_input` with `observe` → open and focus a window with `terminal_attach` / `terminal_focus` → type to verify human takeover and press `Ctrl+] g` to grant control → detach with `terminal_close_view` and verify the PTY survives → release the lease or end the disposable session with `terminal_close` (exact UUID, `lease`, `confirm: true`).

### 4.3 Other CLI or stdio MCP Agent Clients

#### Generic stdio MCP Integration

The bridge includes a local stdio MCP adapter built on the official `@modelcontextprotocol/sdk`. Configure any stdio-capable MCP client with:

```json
{
  "command": "node",
  "args": [
    "/path/to/visible-terminal-bridge-for-agent-clients/bridge/src/cli.js",
    "mcp",
    "--allow-write",
    "--agent",
    "my-agent"
  ]
}
```

- If `--agent` is omitted, the adapter generates `mcp-<8-char-id>` automatically.
- MCP exposes 10 read-only tools by default and adds 10 tools with `--allow-write`. The broker enforces the effective grant for every call.
- Use [`mcp --compact` or `vt-bridge --compact read UUID --since REV`](bridge/CLIENTS.md#smaller-agent-responses) for shorter agent responses. The default output remains available.
- For nonsecret SOL-style logs use [`new --capture-output`](bridge/OUTPUT.md) to enable a 16 MiB per-session buffer. For longer streams start `output UUID --save NEW_FILE --follow` before the burst. Check gaps and keep bulk data outside the prompt.

| Tool | Role | Requires `--allow-write` |
| --- | --- | --- |
| `terminal_info` | Discover runtime ID, version, Node/CLI paths, capabilities, and MCP write mode | No |
| `terminal_list` | List sessions, owners and views (filter by `active` / `exited` / `lost` / `all`) | No |
| `terminal_snapshot` | Read the rendered screen, cursor, and revision (supports `since` diffs and `history`) | No |
| `terminal_wait` | Wait for literal text on the active screen without sending input | No |
| `terminal_events` | Read the current grid or wait for one screen or control change | No |
| `terminal_operation_status` | Look up an input operation UUID on its exact session | No |
| `terminal_secret_status` | Check an authorized reference and its expiry | No |
| `terminal_logs` | Page through authorized audit metadata | No |
| `terminal_output` | Read a captured PTY output page by byte cursor. Check `gap` before using `next`. | No |
| `terminal_replay` | Retrieve an authorized recording page for offline playback | No |
| `terminal_create` | Start an authorized PTY (supports `envRefs` and Windows `wsl: true`) | Yes |
| `terminal_attach` | Open a Windows Terminal window or tab view (`tabOf` / `requestId`) | Yes |
| `terminal_focus` | Request and verify foreground focus by `viewId` | Yes |
| `terminal_close_view` | Detach only the selected viewer while preserving the PTY, other views, and owner | Yes |
| `terminal_acquire` | Obtain an input lease when the session is available | Yes |
| `terminal_renew` | Renew the current lease for its control generation | Yes |
| `terminal_input` | Submit `line`, `text`, or `keys` (exactly one) under a lease, with optional `observe` | Yes |
| `terminal_release` | Release the lease without stopping or interrupting the session | Yes |
| `terminal_close` | End an explicitly authorized PTY (running sessions require exact UUID, `confirm: true`, and current lease) | Yes |
| `terminal_forget` | Discard an exited or lost session and its last screen | Yes |

#### Generic CLI Integration

Clients without MCP can invoke the same JSON CLI directly:

1. Run `node <path-to-bridge>/src/cli.js info` (or an approved `vt-bridge info` shim) to obtain `nodePath`, `cliPath`, `runtimeDirectory`, and `capabilities`—never discover paths by inspecting OS process command lines.
2. Share the same `VTB_RUNTIME_DIR` as the human viewer and other clients.
3. Run `list --status active` and `read` to verify session identity and state, then follow `acquire` → `line`/`text`/`key` → `release`.

---

## 5. Sessions, Multi-Window Views, Handoff, and Closing vs. Detaching

### 5.1 Creating Sessions (`new` / `terminal_create`)

- Automatically starts the local `broker` if it is not running yet.
- Starts **headless** (`viewerCount: 0`); it does not open a window automatically.
- Session `name` is optional (defaults to the first 8 characters of the UUID). When provided, it must be nonempty, must not be a UUID, and cannot duplicate any retained session name (including exited sessions that have not been forgotten).
- Default dimensions are 100 columns × 30 rows (valid range: `cols` 2–1000, `rows` 1–500).
- Default program: `powershell.exe` on Windows; `$SHELL` or `/bin/sh` on Unix.

### 5.2 Multi-Window / Tab Views and Focus (`open` / `terminal_attach` vs. `attach`)

On Windows, `open` (MCP `terminal_attach`) launches a dedicated [Windows Terminal window or tab](https://learn.microsoft.com/en-us/windows/terminal/command-line-arguments) via `wt.exe`:

```powershell
# Open a dedicated window (view A)
$view = node src/cli.js open $session.id | ConvertFrom-Json

# Open a tab in view A's Windows Terminal window (view B, viewing the same PTY)
$tab = node src/cli.js open $session.id --tab-of $view.viewId | ConvertFrom-Json

# Open another dedicated window for the same session (pass a distinct request-id)
$extra = node src/cli.js open $session.id --request-id second-window | ConvertFrom-Json

# Request foreground focus and verify the result
node src/cli.js focus $view.viewId

# Detach only tab view B (view A, PTY process, and input lease remain intact)
node src/cli.js close-view $tab.viewId
```

Key behaviors:

- **Multiple views vs. independent sessions**: The example above opens multiple views of the same PTY. For an **independent shell and independent lease**, create a second session with `new` first and open that session ID.
- **Deduplication on concurrent or repeated opens**: Opening the same session, surface kind (`window` or `tab`), read-only mode, target window, and `requestId` (default `default`) shares one `opening` or `attached` view. Pass a distinct `--request-id` / `requestId` to open an extra copy.
- **`tabOf` target**: Must be an **attached, bridge-launched** view ID (manual `attach` terminals cannot host `--tab-of`).
- **12-second handshake and failure isolation**: `open` waits up to 12 seconds for authenticated attach and first-frame render acknowledgement. Always check `state`. Failed launches return `state: "failed"` with a reason (`LAUNCH_FAILED`, `ATTACH_TIMEOUT`, `UNSUPPORTED_HOST`, `UNSUPPORTED_PATH`, `TAB_HOST_CHANGED`) while keeping the PTY alive; expired handshakes cannot attach later. `list` retains `opening`, `attached`, `failed`, and `disconnected` view records for inspection.
- **Primary view (`primary`) controls PTY size**: When multiple views attach to one session, the first resize-authorized viewer (in handshake order) is `primary` and sets PTY dimensions on resize. When the primary view disconnects, the next eligible viewer becomes `primary` and resizes the PTY.
- **Non-intrusive focus (`focus` / `terminal_focus`)**: On Windows, focus uses PowerShell, UI Automation, and [Win32 foreground checks](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setforegroundwindow), binding HWND, Windows Terminal PID, and Tab Runtime ID once attached (so title edits and tab reordering do not retarget it). No keystrokes are ever synthesized. Check `focused` and `reason` (Windows may return `foreground-denied`, `tab-selection-unsupported`, `window-unavailable`, `unsupported-host`, `focus-unavailable`, or `disconnected`).
- **Manual `attach SESSION`**: Runs inside any interactive terminal as `kind: "manual"`, without requiring `wt.exe`; calling `focus` on a manual view returns `unsupported-host`.

### 5.3 Ownership and Handoff (Control / Lease)

Each session tracks three control states with a monotonically increasing `generation`:

- `available`: Unowned; any authorized agent can call `acquire`.
- `agent` holds a principal-bound lease, valid for five minutes by default. Renew with the lease and current generation. See [input arbitration](bridge/INPUT.md).
- `human` belongs to one interactive view. After a disconnect, another authorized human view can explicitly take over. After handoff the agent must acquire and read a fresh snapshot before writing.

**Keyboard shortcuts in an attached human viewer:**

| Input | Action |
| --- | --- |
| Ordinary key in a live interactive view | Take control from the agent and forward the key. Use explicit takeover if another person is writing. |
| `Ctrl+] g` | Hand off the current context including unfinished input. No Enter is sent. |
| `Ctrl+]` then `t` | Take control without sending any character to the shell |
| `Ctrl+]` then `d` | Detach only this viewer; keep the underlying session and processes running |
| `Ctrl+]` then `Ctrl+]` | Send a literal `Ctrl+]` to the underlying program |

Notes:

- Passive viewing never steals an agent lease; terminal focus reports (`\x1b[I` / `\x1b[O`) are filtered out and not treated as human keystrokes.
- Ownership transitions **never** interrupt running processes.
- Revoked leases cannot be reused; after human grant, an agent must `acquire` a fresh lease and read the latest screen before sending input.

### 5.4 Closing a View vs. Releasing a Lease vs. Closing a Session

| Action | CLI / MCP | Stops PTY process? | Affects other views? | Effect on lease | Key rules |
| --- | --- | --- | --- | --- | --- |
| **Close one view** | `close-view VIEW_ID` / `terminal_close_view` / `Ctrl+] d` | **No** | **No** | **Unchanged** | Detaches only that viewer. A manual viewer returns to its caller; a dedicated WT window/tab closes on normal viewer exit per WT close-on-exit settings. The bridge never kills Windows Terminal itself. |
| **Release lease** | `release SESSION --lease LEASE` / `terminal_release` | **No** | **No** | Becomes `available` | Hands back input control without closing views or stopping processes. |
| **Close session** | `close SESSION` / `terminal_close` | **Yes (terminates)** | **Yes (closes)** | Becomes `available` on exit | Waits up to 5 seconds and returns `status`, `exit`, and `pending` (if still `pending`, inspect or retry by ID). CLI accepts name or UUID; MCP on a running session requires **exact UUID**, `confirm: true`, and **that agent's own valid lease**. Retrying an already exited ID is safe and idempotent. |
| **Forget session** | `forget SESSION_ID` / `terminal_forget` | Exited or lost only | Clears records | — | Save evidence before forgetting, eviction or shutdown. The last 32 ended sessions are retained by default. |
| **Stop broker** | `stop` (CLI only) | Refuses while active | — | — | Starting, running and closing sessions block stop. Clean shutdown removes registration and credentials. |

> **Exit detail**: When the underlying process exits naturally, the bridge keeps any manual `attach` viewer open and displays the exit code in the status bar (press any key to exit). When a session is terminated via explicit `close` and finishes exiting, all views (including manual ones) are detached.

---

## 6. Status Bar, Secret Env Injection, Auto-Wait, and Receipts

### 6.1 Bottom Status Bar and Window Title

The bottom row shows the current owner and one relevant shortcut. Blue `AGENT codex` or `AGENT antigravity` includes the actual agent name. Green `YOU` marks this writer and `HUMAN` marks another human view. Yellow `AVAILABLE` means an agent may acquire a lease. Read-only and private views are marked separately. Short session and view IDs remain in the title.

Human input takes over by default. To require `Ctrl+] t` only during an agent lease, set `VTB_AUTO_TAKEOVER=0` for the client opening the view. Keys, paste and wheel events are then discarded while the agent owns input. An idle terminal still accepts the first key. See [configuration and scope](bridge/VIEWER.md#automatic-takeover).

Press `Ctrl+]` to see more keys. Use `t` to take over or `g` to hand off the current input without pressing Enter. The agent must acquire a fresh lease.

- Use `attach SESSION --read-only` or `open SESSION --read-only` for observation without typing or resizing the shared PTY.
- Press and release Ctrl+] then use `c` to freeze for host copy, `u` or `j` to page through history, and `l` to return live.
- Use `p` for a private request. Wait for confirmation before typing. Use `P` to request disclosure after clearing both screens and scrollback. See [native views](bridge/VIEWER.md) and [privacy](bridge/SECRETS.md).
- Observe via `terminal_events`. Save a unique `operationId` before writing and use `terminal_operation_status` after a lost response. Investigate an unknown outcome before taking another action.

### 6.2 One-Use Secret Environment References (`secret --stdin`)

When launching a **trusted new program** that accepts credentials via environment variables, avoid passing secrets in command arguments, MCP tool inputs, interactive keystrokes, or logs. Use `secret --stdin` instead:

- Must be piped over **stdin** (interactive TTY input is rejected): one nonempty UTF-8 line up to **8192 bytes**, containing no `\0`, `\r`, or `\n` (a single trailing `\r\n` or `\n` is stripped automatically).
- Returns only `{ "ref": "<UUID>", "expiresAt": "<ISO timestamp>" }`. The broker keeps the value in memory for at most **5 minutes**.
- **Single-use consumption**: A validated spawn attempt consumes all references in the request immediately—**including when the spawn fails**.
- There is **no** MCP tool to register or read secret values.
- Variable names must match `/^[A-Za-z_][A-Za-z0-9_]*$/`, cannot repeat, and cannot use reserved names: `__proto__`, `TERM`, `WSLENV`, `VTB_RUNTIME_DIR`, `VTB_CREDENTIAL_FILE`, `CODEX_PERMISSION_PROFILE` (case-insensitive).

**PowerShell 7 example (authorized `ipmitool -E` SOL session via WSL):**

See the [ipmitool manual](https://github.com/ipmitool/ipmitool/blob/master/doc/ipmitool.1.in) for `-E` and [WSLENV's `/u` flag](https://learn.microsoft.com/en-us/windows/wsl/filesystems). Replace `<host>` and `<user>` with approved non-secret identifiers:

```powershell
# PowerShell 7 supports -MaskInput for hidden local prompting
$ref = (Read-Host -MaskInput 'Operator password' | node src/cli.js secret --stdin | ConvertFrom-Json).ref

# --wsl is Windows-only and appends NAME/u to the child process WSLENV
node src/cli.js new --name console --program wsl.exe --env-ref "IPMITOOL_PASSWORD=$ref" --wsl -- --exec ipmitool -I lanplus -H <host> -U <user> -E sol activate
```

- For native Windows or Unix programs, omit `--wsl` and repeat `--env-ref NAME=REF` as needed.
- Over MCP, pass `envRefs: { "IPMITOOL_PASSWORD": "<one-use ref>" }` (and `wsl: true` for WSL on Windows) to `terminal_create`—never pass raw secret values.
- **Security boundaries**: Treat unused `ref` values as sensitive capabilities. This mechanism **cannot** alter the environment of an already-running shell, prevent the child from printing the variable, or hide it from child descendants or privileged / same-user process inspection.

### 6.3 Automatic Waiting and Observation Modes

You can wait read-only or observe immediately after sending input:

- **Standalone wait**: `node src/cli.js wait demo --text MARKER [--timeout 10000] [--after REV]` (MCP `terminal_wait`). Waits for literal text `MARKER` on screen; if the session exits first, returns `matched: false, reason: "exited"`.
- **Pre-input revision guard**: `line` / `text` / `key` accept `--expect REV` (MCP `expectRevision`) to reject input with `SCREEN_CHANGED` if the screen changed since your snapshot.
- **Post-input observation (choose one)**:

| CLI flag | MCP `observe` | `reason` | Trigger |
| --- | --- | --- | --- |
| `--observe` | `{}` | `observed` | Next screen revision |
| `--until MARKER` | `{"text":"MARKER"}` | `matched` | Subsequent screen contains literal `MARKER` |
| `--quiet 250` | `{"quietMs":250}` | `quiet` | Change followed by 250 ms without revisions |
| `--until-exit` | `{"exit":true}` | `session-exited` | PTY process exits (includes `exit` info) |

Rules:

- `--timeout` / `timeoutMs` defaults to **10000 ms** (allowed range: **1–300000 ms**); `quietMs` must be positive and strictly shorter than `timeoutMs`.
- PTY process exit ends any pending observation early with `session-exited`.
- Once input is written, observation is **read-only** (even if the human takes control mid-wait).
- Timeouts return `reason: "timeout"` plus a current snapshot. The observer **never** retries input or reacquires a lease automatically; inspect the snapshot before acting again.

### 6.4 Execution Receipts and Screen Snapshots

- **Quick receipt (no observe option)**: `{ "submitted": true, "session": "<uuid>", "revision": <pre-write revision> }`. This confirms **input submission only**—not command completion or success.
- **Extended receipt (with observe)**: Adds `beforeRevision`, `reason`, and a full `snapshot` (`revision`, `control`, `cursor`, `buffer`, `lines`, `status`, `exit`, etc.).
- **Important**: Command echo, a screen change, a `quiet` window, or even a `matched` string alone **cannot prove command success**. Always verify with a unique marker absent from echo/history, real command output, exit evidence, or your test runner.
- **Incremental reads and scrollback**:
  - `read demo --since REV` (MCP `since`): Returns `incremental: true` with changed rows (`changes`) when `REV` is still in the last **8 cached snapshots**, buffer type and dimensions match, and `history` is `0`.
  - `read demo --history 50` (MCP `history`): Includes up to **1000 lines** of recent scrollback.

### 6.5 Input Commands and Named Keys Reference

- `line SESSION --lease LEASE --text COMMAND`: Submits a single line plus Enter (`COMMAND` cannot contain `\r` or `\n`; `--stdin` is not supported).
- `text SESSION --lease LEASE (--text TEXT | --stdin)`: Sends raw text without Enter. `--stdin` is ordinary PTY input that can be echoed and recorded—never use it for credentials.
- `key SESSION --lease LEASE KEY...`: Sends named keys in order:
  - `enter`, `tab`, `esc` / `escape`, `backspace`
  - `up`, `down`, `left`, `right`, `home`, `end`, `delete`, `insert`, `pageup`, `pagedown`
  - `f1`–`f12`
  - `ctrl-a`–`ctrl-z` (case-insensitive; `+` is normalized to `-`)

Run `node src/cli.js --help` at any time for the complete CLI usage summary.

---

## 7. Verified Platforms, Limitations, and Permission Model

### 7.1 Verified Platforms and Test Results

| Platform / Component | Status | Notes |
| --- | --- | --- |
| **Windows 11 (`bridge/`)** | Local acceptance | `npm test` covers the real PTY, CLI, MCP and human handoff. `npm run test:windows` adds native windows, tabs, focus outcomes and viewer survival. Record other platforms separately in the [acceptance matrix](bridge/RELEASE.md). |
| **Windows Codex Desktop (`codex/scripts/terminal.py`)** | **Windows only** | Targets Codex Desktop-hosted `powershell.exe`, `pwsh.exe`, and `cmd.exe` via public Windows console APIs. |
| **Unix (Linux / macOS)** | **Needs E2E validation** | Underlying `node-pty`, Unix domain socket permission checks, and code paths are implemented, but still require separate end-to-end verification. `open`, `focus`, and `--wsl` are currently Windows-only. |

Run the test suite locally (uses private temporary runtimes and no remote hardware):

```powershell
cd bridge
npm test              # Core CLI, PTY, manual viewer, MCP, secret env, and lifecycle suite
npm run test:windows  # Also launches real Windows Terminal windows/tabs (keep desktop free while running)
```

### 7.2 Current Limitations

- **Rendering and interaction** includes text, styles, cursor state, structured grids, read-only viewing, history and supported TUI mouse modes. Graphics protocols are outside this release. Audit and recording require explicit opt-in and authorization. See [the client guide](bridge/CLIENTS.md).
- **Windows semicolon path limit**: `wt.exe` treats `;` as a command separator. If `node.exe`, `cli.js`, or `VTB_RUNTIME_DIR` contains `;`, `open` fails with `UNSUPPORTED_PATH`.
- **Platform-specific features**: Managed windows/tabs (`open` / `terminal_attach`), `focus`, and `--wsl` are Windows-only. Non-Windows `info.capabilities` reports `viewerHost: null`, `focus: false`, and `wsl: false`; manual `attach` remains available.
- **OS foreground restrictions**: `focus` on Windows may return `foreground-denied` or `tab-selection-unsupported` as explicit negative results; the bridge never synthesizes input to force focus.
- **Upstream native caveats**: `node-pty`'s `useConptyDll` is marked experimental upstream; on Windows, native worker handles may linger briefly after a PTY exits.
- **Env injection scope**: `envRefs` applies only when spawning a new session program and cannot change an existing interactive shell's environment.

### 7.3 Permission and Security Model

- **Local IPC only (no TCP listener)**: The broker **never** listens on a TCP port. It uses a local Windows named pipe (`\\.\pipe\visible-terminal-bridge-<hash>`) or a Unix domain socket (`<runtimeDir>/bridge.sock`).
- **Private runtime and credentials**. The default is `%LOCALAPPDATA%\VisibleTerminalBridge` on Windows or `$XDG_RUNTIME_DIR/visible-terminal-bridge-<uid>` (falling back to temp) on Unix. [Protocol 2](bridge/PROTOCOL.md) uses a metadata-only `broker.json` and [per-principal credential files](bridge/ACCESS.md). The broker enforces grants and scope on direct clients, CLI and MCP. Select a delegated identity with `VTB_CREDENTIAL_FILE`.
- **Instance isolation**: Set `VTB_RUNTIME_DIR` to isolate an instance for development or testing; collaborating participants must point to the same directory.
- **Role ceilings** limit the permissions the operator can delegate. `observer` supports reading and passive attachment, `human` adds interactive input and sizing, and `agent` supports explicit PTY and view operations. The local `control` identity also manages credentials, secret registration and shutdown. An authenticated client may only narrow its authority. See the [grant table](bridge/ACCESS.md).
- **No elevation or sandbox bypass**: The broker and PTY inherit the launching user's privileges and never request elevation. If `CODEX_PERMISSION_PROFILE` is set to anything other than `danger-full-access` (ignoring a leading `:`), both the CLI and broker reject access with `RESTRICTED_PROFILE`. Never use the bridge to circumvent denied sandbox operations.
- **Cooperative leases, not OS isolation**: Input leases coordinate cooperative clients running under the same authorized OS user; they are not OS-level security isolation against arbitrary processes running as that user.
- Write-capable MCP tools require explicit `--allow-write`. Closing a running session requires the exact session UUID, `confirm: true` and the calling MCP agent's valid lease. Only ended sessions can be forgotten.

---

## 8. Further Reading

- [Simplified Chinese README (README.zh-CN.md)](README.zh-CN.md)
- [Detailed Bridge Guide (bridge/README.md)](bridge/README.md)
- [Google Antigravity Integration (antigravity/README.md)](antigravity/README.md)
- [Codex Visible Terminal Skill (codex/SKILL.md)](codex/SKILL.md)

---

## 9. License

Licensed under the [Apache License, Version 2.0](LICENSE).
