# Running Visible Terminal Bridge

**English** · [简体中文](README.zh-CN.md) · [Project home](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/README.md) · [Codex](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/doc/codex/README.md) · [Antigravity](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/doc/antigravity/README.md) · [Other agents](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/doc/AGENT-INTEGRATION.md) · [How it works](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/doc/HOW-IT-WORKS.md)

A **session** holds a running shell or other program. A **view** shows its screen. A **lease** lets one agent write to it. The broker manages all three. Use a session ID to send input and a view ID to focus or detach one window.

For server validation, see the [SIT guide to SSH, serial consoles and BMC SOL](SIT.md). A [software loopback](SIT.md#try-a-loopback-without-a-board) exercises a serial client without opening a device.

This guide covers **0.5.0-dev.0 with Protocol 3**. Use matching broker, viewer and adapter versions. Check `info` for [negotiated features](PROTOCOL.md#protocol-3-feature-discovery). Use a separate runtime when trying the package.

- After each acquisition, read the screen and inspect any unfinished input. An agent cannot close the human writer's view.
- Save a fresh operation UUID before each creation or input. For a missing reply, check the [operation rules](INPUT.md) before trying again.
- `list` reports `captureOutput` and the recovery grace period `recoveryMs` in milliseconds when supported. A lost PTY ends `--follow` with a nonzero exit and preserves the captured prefix.
- Give each chat a stable [conversation UUID](INPUT.md#sharing-a-client-across-conversations). Use `--conversation-id` or MCP `conversationId` for creation, acquisition, snapshot, wait, input, renewal, operation lookup, release and agent close. A [shared agent grant](ACCESS.md#shared-agent-grants) can enforce this with `--require-conversation`. It is off by default.

## Start here

For a first run, follow the [Windows demo](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/README.md#try-it-on-windows-11). The examples below use the same operator PowerShell and its `$cli`, `$session` and `$view` variables.

If you [built the development package](RELEASE.md#build-and-install-as-a-user), open PowerShell in the output folder. Install it in a fresh directory with Node.js 20 or newer.

```powershell
$prefix = Join-Path $env:LOCALAPPDATA 'VTB\install\0.5.0-dev.0'
npm.cmd install --prefix $prefix --no-audit --no-fund .\visible-terminal-bridge-0.5.0-dev.0.tgz
$cli = Join-Path $prefix 'node_modules\visible-terminal-bridge\src\cli.js'
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA ("VTB\trial-" + [guid]::NewGuid().ToString('N'))
node $cli info
```

Resume the Windows demo at `$session = node $cli new`. Keep the installed `$cli` path and this runtime. `info` can report `offline` before the broker starts. An authorized local `new` starts it automatically. Delegated clients need an operator to start it first.

For a persistent operator terminal use `node $cli start --foreground`. Keep that terminal open. In another terminal select the same runtime directory. Check `runtimeId`, `brokerInstanceId` and `health.status` before sending anything. A different broker has different sessions and grants.

## Unix quick start

On Linux or macOS, open an interactive shell in the `dev` repository root. This example uses a private temporary runtime and your current terminal. The Windows Terminal commands `open` and `focus` are specific to Windows.

```sh
npm ci --prefix ./bridge
VTB_RUNTIME_DIR=$(mktemp -d "${TMPDIR:-/tmp}/vtb-demo.XXXXXXXX") || exit 1
export VTB_RUNTIME_DIR
node bridge/src/cli.js new --name demo --no-attach --program /bin/sh
node bridge/src/cli.js attach demo
```

Run `echo $$` inside the shell. Press `Ctrl+]` then `d` and run `node bridge/src/tui.js`. Select `demo` and press `Enter`. The PID printed by `echo $$` should be unchanged. To finish, type `exit` in the demo shell, dismiss the final screen with `q`, leave the manager with `Q` and run `node bridge/src/cli.js stop`.

## Session manager

Run `vtbtui` if the package binaries are on your PATH. From the repository run `node bridge/src/tui.js`. Use the same terminal environment as `vt-bridge list`, including `VTB_RUNTIME_DIR` for a custom runtime. The manager connects to an existing broker and shows only sessions your credential can see.

Use **Up/Down** for a live, read-only preview. Selecting a session leaves its size and input owner unchanged. **Created by** is the authenticated name at creation. It shows `Unknown` for recovered sessions without that information. **Control** is the current writer. A human who disconnected without handing off appears as `Human offline`.

- **Enter** attaches, **V** watches, and **Ctrl+]** then **d** returns to the list. **Q** exits the manager and leaves sessions running.
- **D** toggles details, including any public target and task labels declared at creation. **/** and Enter filter by session name. **Esc** cancels a prompt or clears the filter.
- In Details, a local operator can use **G** to toggle guided prompts for the selected running, public session. The setting defaults to Off and is scoped to the local broker instance and session UUID. A compatible local MCP workflow checks this setting along with current input authorization and prompt conditions. SSH-relayed and read-only clients have this setting disabled.
- Local operators can use **N** to create a default shell and **O** to open a separate Windows Terminal window. **K** ends the selected running session and **F** discards an exited or lost session record. Both show the target ID and name and require typing `yes` and pressing Enter. Unavailable actions depend on your grant and platform.

## Windows and sessions

| Goal | Command |
| --- | --- |
| List running and closing sessions | `node $cli list --status active` |
| Start a shell without a view | `node $cli new --no-attach --program cmd.exe` |
| Create a shell and request a window | `node $cli new --attach --hold-on-exit onError --program cmd.exe` |
| See the original target and task labels | `node $cli list --creation-context` |
| Open a Windows Terminal view | `node $cli open $session.id` |
| Open another window on the same session | `node $cli open $session.id --request-id second` |
| Use the current terminal as a viewer | `node $cli attach $session.id` |
| Watch without sending input or resizing | `node $cli attach $session.id --read-only` |
| Close only the selected window or tab | `node $cli close-view $view.viewId` |

If the demo opened a Windows Terminal window, try opening a read-only tab in it, requesting focus and closing just that tab. Skip this block if you attached in the current terminal.

```powershell
$tab = node $cli open $session.id --tab-of $view.viewId --read-only | ConvertFrom-Json
if ($tab.state -ne 'attached') { throw $tab.reason }
node $cli focus $tab.viewId
node $cli close-view $tab.viewId
```

When creating with `--attach`, check `id` first, then `view` or `attachError`. A window failure can leave the new shell running. Open its existing ID instead of starting a duplicate. [Auto-attach and exit policies](VIEWER.md#hold-on-exit)

Matching `open` requests reuse the same view. Choose a different request ID for an extra view. The first eligible interactive view controls the shared terminal size. [View lifecycle](VIEWER.md)

## Takeover and handoff

Press **Ctrl+]**, release it, then press one of the keys shown on the bottom row. For example, `c Copy` freezes the screen for selection. Use `t Take over` to take control or `g Hand off` to give it back. The title carries the session and view IDs.

With `history` permission, scroll up for [local history](VIEWER.md#wheel-history) without taking control. Scroll to the bottom or press **Esc** to return live. Press **Ctrl+]** then **c** to select text at the current position or page with **PgUp/PgDn**. For serial clients that also use `Ctrl+]`, press the prefix twice to send one literal key.

| Key | Action |
| --- | --- |
| `t` | Take control without typing into the program. |
| `g` | Hand off the current input, including unfinished text. No Enter is sent. |
| `d` | Detach this view. The shell keeps running. |
| `c`, `u`, `j`, `l` | Freeze for selection, page up, page down, return to live output. |
| `p`, `P` | Request private input, then request a return to sharing. |
| `Ctrl+]` | Send a literal Ctrl+] to the program. |

Human input takes over from an agent by default. A second human view needs `Ctrl+] t`. To prevent accidental input during an agent lease, set `$env:VTB_AUTO_TAKEOVER = '0'` before opening a new view. Wait for `YOU` before typing. Unset the variable or use `'1'` to restore the default. A broker started with `0` applies that policy to every interactive view. Read-only views stay read-only. [Configuration details](VIEWER.md#automatic-takeover)

For a password prompt, wait for `PRIVATE` and check that the program has disabled echo. Before pressing `Ctrl+] P`, have the trusted program clear the screen and history. `PRIVATE_RESIDUE` means sharing remains suspended. For a new trusted child process, an operator can pipe a value to `secret --stdin` and pass a one-use reference in `envRefs`. Never put passwords in command arguments or MCP calls. [Private input and environment references](SECRETS.md)

## Run one command as an agent

Use the idle PowerShell demo after handing off with `Ctrl+] g`. Check that the prompt is ready and that no one has left an unfinished command. This operator-side example simulates a writer. Give real agents [separate credentials](ACCESS.md).

```powershell
$id = $session.id
$chat = [guid]::NewGuid().ToString()
$held = node $cli acquire $id --agent demo --conversation-id $chat --include-snapshot | ConvertFrom-Json
if ($LASTEXITCODE -or -not $held.snapshot) { throw 'Check the owner and session' }
$held.snapshot.lines
```

Inspect the displayed lines before continuing. Stop if the host, program or partial input differs from what you expect. At the idle demo prompt, submit the next block.

```powershell
$op = [guid]::NewGuid().ToString()
$held.lease | node $cli line $id --conversation-id $chat --lease-stdin --generation $held.control.generation --expect $held.snapshot.revision --operation-id $op --text "Write-Output ('VTB_'+'READY')" --until VTB_READY --settle-quiet-ms 250
```

Look for `reason: matched` and `VTB_READY` in the returned screen. The command builds the marker in two pieces so the echoed command cannot satisfy the wait. `settled` says whether the screen reached the requested quiet interval after the match. Check actual output or an exit code before concluding that a job succeeded.

```powershell
node $cli operation-status $id --conversation-id $chat --operation-id $op
$held.lease | node $cli release $id --conversation-id $chat --lease-stdin
```

Use `line` to submit, `text` to type without Enter and `key` for keys such as `left`, `tab`, `esc` or `ctrl-c`. Keep the lease in memory. After a takeover, wait for explicit handoff, then acquire a new lease and read the screen again. [Lease and operation rules](INPUT.md)

| After submitting input | CLI option | MCP `observe` |
| --- | --- | --- |
| Next screen change | `--observe` | `{}` |
| A specific marker | `--until VTB_READY` | `{"text":"VTB_READY"}` |
| A change followed by quiet | `--quiet 250` | `{"quietMs":250}` |
| End of the local PTY | `--until-exit` | `{"exit":true}` |

With no observation option, the receipt confirms submission only. On a timeout or a lost reply, check the operation ID and inspect the session before doing anything else. Never resend automatically.

For a checked nonsecret foreground command, use `line --capture` or `terminal_input.capture` for command status and short stdout and stderr previews. Full logs stay local. For fixed prompts, enable guided replies in Details and pass `terminal_input.replies`. [Modes, permissions and receipts](CLIENTS.md#command-receipts-and-guided-replies)

## Read less, keep the evidence

```powershell
$now = node $cli read $session.id | ConvertFrom-Json
node $cli --compact read $session.id --since $now.revision
node $cli read $session.id --structured
node $cli read $session.id --history 50
```

The default response keeps the original JSON format. `--compact` goes before the CLI command. Use `mcp --compact` with stdio. Apply `scrollUp` before replacing changed rows. If the previous revision is missing, ask for a full screen. Use `events` to wait for changes. [Compact format and examples](CLIENTS.md#smaller-agent-responses)

### Save a continuous stream

For **nonsecret** output, create a new session with capture enabled. Start the collector before running the workload in the new window. Wait until the destination file exists.

```powershell
$logOp = [guid]::NewGuid().ToString()
$logs = node $cli new --operation-id $logOp --capture-output --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not start capture' }
node $cli open $logs.id
$path = Join-Path $env:LOCALAPPDATA "VTB\output-$($logs.id).vt"
node $cli output $logs.id --save $path --follow
```

The collector keeps running until the shell exits or the PTY is lost. Press Ctrl+C **in the collector console** to stop just the export. The in-memory ring holds the latest 16 MiB per opted-in session. Check `output UUID --limit 0` for bounds. For pages, pass `next` back as `--after`. A gap means some bytes are unavailable. A slow collector can also fall behind.

Capture can include program echoes and control codes. Private mode clears the ring, and `envRefs` cannot be used with capture. Previously saved files remain on disk. For original byte fidelity, also keep the source log. [Output guide](OUTPUT.md) · [Separate audit and recording settings](AUDIT.md)

## MCP tool reference

Start with `node $cli mcp --compact` for 10 read tools. Adding `--allow-write` exposes 10 more. The broker checks each permission and session independently. An unset `VTB_CREDENTIAL_FILE` selects the local operator credential. Use a dedicated grant for each agent.

| Mode | Tools | Purpose |
| --- | --- | --- |
| Read | `terminal_info`, `terminal_list` | Find the broker, sessions and open views |
| Read | `terminal_snapshot`, `terminal_events`, `terminal_wait` | Read the screen, wait for a change or find text |
| Read | `terminal_output`, `terminal_operation_status`, `terminal_secret_status` | Page captured output or check a previous request |
| Read | `terminal_logs`, `terminal_replay` | Read authorized audit events and recordings |
| Write mode | `terminal_create`, `terminal_attach`, `terminal_focus`, `terminal_close_view` | Create a session or manage Windows Terminal views |
| Write mode | `terminal_acquire`, `terminal_renew`, `terminal_input`, `terminal_release` | Acquire, renew, type or release |
| Write mode | `terminal_close`, `terminal_forget` | End a session or discard a retained record |

To close a running session over MCP, obtain explicit authorization and pass its exact UUID, the current lease and `confirm: true`. If `pending` is true, check status again. Only `exited` and `lost` records can be forgotten. The broker refuses to stop while any session is active. [Broker lifecycle](BROKER.md)

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No visible window | Look for `attachError` or an existing session in `list`. Use `new --attach` on Windows for a new session, `open` for an existing one or `attach` in the current terminal. Check `wt.exe` and avoid semicolons in launch paths. |
| View opens behind another window | Inspect `focused` and `reason`. Windows may refuse foreground focus. Select the tab yourself. |
| Empty list or `FORBIDDEN` | Compare runtime, instance pin, grant and exact session ID. A grant starts with an empty scope unless the operator selects sessions. |
| `CONVERSATION_REQUIRED` | Pass this chat’s original UUID. Never drop the binding to retry. |
| `SCREEN_REQUIRED` | Read the screen again with the current lease holder’s conversation after handoff. |
| `LEASE_REVOKED` or `SCREEN_CHANGED` | Stop typing. Check the owner and read a fresh screen. Wait for handoff if a human has control. |
| `OUTPUT_GAP` | Keep the partial file. Record the missing interval and recover from the source if possible. |
| `STALE_INSTANCE` | Confirm the new instance. Reissue ordinary grants, check [managed bindings](BINDINGS.md) and update static pins. |

From the source `bridge/` directory, run `npm test` for the CLI/MCP smoke test or `npm run test:windows` to open real windows and tabs. Use a free desktop for the latter.

[Installation and upgrades](RELEASE.md) · [Managed grants](BINDINGS.md) · [Windows recovery](RECOVERY.md) · [Protocol](PROTOCOL.md) · [PTY](PTY.md) · [Screen](SCREEN.md) · [SSH relay](REMOTE.md) · [License](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/LICENSE)
