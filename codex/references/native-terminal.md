# Native Windows terminal

For an authorized native fallback, use the current thread's visible terminal. The Windows console behind the panel accepts real keyboard events and exposes its active screen and cursor. The bundled standard-library Python helper uses the public Windows console APIs. The app's console has its own session, separate from both the managed VTB PTY and the `exec_command` PTY.

## Bind the visible terminal

1. Read the current thread's terminal with `mcp__codex_app__read_thread_terminal({})` when available. If a suitable session is already connected, reuse it after checking the machine identity and current activity. Keep the existing session if the user is controlling it.
2. If there is no appropriate terminal, run the helper's `list`, open a terminal with `mcp__codex_app__open_in_codex({target:{type:"terminal"}})`, then read the app terminal again. A `queued` response can mean the panel has yet to start. Wait for actual output and correlate any new shell process with the current thread. The app terminal ID is distinct from an `exec_command` session ID.
3. Match the current app terminal's exact cursor line or distinctive visible text using `match`. Use the complete returned `target` (PID and process creation time) for all subsequent input. Confirm the screen with `read`. If multiple terminals match, use more distinctive screen text or correlate the newly opened shell. If the target is still ambiguous, obtain a unique marker from the user before typing.

Resolve `scripts/terminal.py` from the actual skill root (one level above this reference). The following uses the default installation directory or `CODEX_HOME`. Before running the match, set `$prompt` and `$distinctScreenText` to the exact visible cursor line and a distinctive text fragment from the current thread.

```powershell
$base = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$terminal = Join-Path $base 'skills/codex-visible-terminal/scripts/terminal.py'
python $terminal list
$match = python $terminal match --line $prompt --contains $distinctScreenText | ConvertFrom-Json
if ($LASTEXITCODE -or !$match.unique) { throw 'Identify the exact visible terminal' }
$target = $match.matches[0].target
$screen = python $terminal read --target $target | ConvertFrom-Json
$screen
```

If the prompt alone identifies the target, use `match --line $prompt` without the additional text. Recreate these controller variables in separate shell tool calls or pass their values directly. The visible terminal itself stays alive. `read` returns the active text screen, cursor position and `cursor_line`. Use the latest inspected line to guard command input. Read again after each action. A resized window or changed prompt requires a fresh read. Use the app's terminal snapshot for recent output that has scrolled off the active screen.

## Interact with the session

At an idle, verified Linux shell, send one command using the fresh screen from the previous example.

```powershell
$command = 'hostname; id; tty; printf ''%s\n'' "$SSH_CONNECTION"'
python $terminal line --target $target --expect-line $screen.cursor_line --text $command
python $terminal read --target $target
```

`line` submits one command with Enter. `text` types text for editing, for example `text --target $target --expect-line $prompt --text 'cd /tm'` with the current prompt. `key` accepts named keys including arrows, `tab`, `enter`, `esc`, `ctrl-c`, Ctrl+A through Ctrl+Z, and common navigation and function keys. Use `--expect-contains` to check a distinctive TUI screen before acting when useful. For command and password input, the helper requires an exact observed cursor line. The return value confirms submission of input events. Determine command success or interruption by reading the terminal and checking actual results.

For credentials, prefer an existing SSH key or allow the user to enter the password directly. If the user authorized password entry by the agent, use `secret --target $target --expect-line $passwordPrompt` on a terminal with non-echoing input, supplying the password to its prompt with `write_stdin`. Alternatively add `--env $secretVariable` with the name of the already-populated secret environment variable. Keep credentials out of command arguments, screen logs, evidence, skills and reports. Confirm the login result in the visible pane.

When the user takes over, stop sending input. This helper performs one operation per call and leaves the session available for manual operation. Read the current screen before resuming, and reuse the bound target while it remains valid.

## Test-machine SSH workflow

- Resolve authorized credentials, targets and test scope from the conversation and project notes. Follow the global and project machine identity, occupancy, evidence and verdict rules.
- In an idle local PowerShell pane, set `$env:TERM = 'xterm-256color'` and run `ssh -tt -o ConnectTimeout=8 user@host` using the authorized account and address. Use normal OpenSSH host-key verification. If a host key has changed, confirm the correct fingerprint and pin the verified key before connecting. Read the prompt before sending more input.
- On the remote shell, confirm the machine and connection using `hostname`, `id`, `tty`, and `SSH_CONNECTION` or the applicable project identity checks. Preserve that SSH session across commands and TUI interactions. Before testing, check occupancy and the case-specific preconditions. Keep the test's official runner or persistent execution method for long-running tests, and archive complete results through the existing evidence workflow.
- Use established script deployment and file-transfer methods when appropriate. If the visible terminal is unavailable, has an occupied unrelated session, or cannot be used within the active permission profile, use the authorized existing SSH route and state any material fallback. Read-only monitoring and parallel automation already required by the test retain their existing execution paths.

## Serial and BMC SOL

Start the authorized interactive serial client or BMC SOL client in the verified visible native shell. Confirm the configured serial device or BMC address and the machine shown on the console. Check the current activity before typing, and use the helper's ordinary `text` and `key` operations for navigation. Leave power actions and other machine-changing operations within the approved test scope. Preserve the console client's original logs or use the project's existing capture method for continuous output.

## Permission boundary

Use the helper only for the authorized user-visible console in the current Windows session. The helper checks the actual Codex permission profile, terminal process identity, user token and integrity level. It permits attachment under the verified `danger-full-access` profile. If the current profile or terminal access is restricted, use an approved native execution or permission workflow. Never alter the profile environment variable, elevate privileges, or use the terminal to circumvent a denied action. Prefer a standard-user terminal. An existing elevated console may be used for already-authorized ordinary operations, with no elevation requested by the helper.
