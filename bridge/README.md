# Shared Terminal Bridge

A shared terminal bridge for human-visible and agent-controlled PTY sessions. The Windows backend has been verified on Windows 11. The underlying libraries also target Unix platforms, which need separate end-to-end validation.

```text
Human terminal (attach) ----+
                            |
Agent CLI ------------------+-- Local broker -- PTY -- shell / SSH
                            |
Agent MCP (stdio) ----------+
```

The broker owns the child process and terminal emulator. Detaching a viewer or disconnecting an agent leaves the process running. The headless xterm emulator parses PTY output into screen cells, and the attached human terminal renders those cells with colors and cursor position. Terminal device queries are answered inside the broker, keeping terminal-generated replies separate from human keystrokes.

See [VTB protocol 2](PROTOCOL.md) for negotiation, the public schema, version 1 migration and an independent client.

See [local authorization](ACCESS.md) for scoped credentials, permission ceilings and OS checks.

See [PTY behavior and platform tests](PTY.md) for process ownership, output flow and exit evidence.

See [running a persistent broker](BROKER.md) for user-level startup, instance checks, retention and recovery.

## Install and run

Use Node.js 20 or newer and npm. Install dependencies in this directory with `npm ci`. Windows uses the ConPTY DLL shipped by `node-pty`. Its `useConptyDll` option is marked experimental by upstream. It closes the PTY by handle and avoids the default backend's delayed console enumeration and PID fallback. Review native package installation scripts under your local npm policy.

Create a shared session from PowerShell:

```powershell
node src/cli.js info
$session = node src/cli.js new --name demo --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
node src/cli.js list --status active
```

`new` starts a local broker if needed. The PTY is initially headless. In an interactive terminal on the same account, run the following from the `bridge` directory to host a manual viewer:

```powershell
node src/cli.js attach demo
```

The attached terminal shows the actual shared PTY screen. Both the human and agent interact with the same shell, environment, and SSH process. For example, enter `ssh -tt user@host` in this shared shell and type the password manually if needed. Keep the normal host-key validation and the test machine's own authorization rules.

The bottom status bar displays the active input owner and one relevant shortcut. Press Ctrl+] to expand the menu. The title carries the short session and view IDs. The viewer reserves one row for it. Use `node src/cli.js attach demo --read-only` to watch without shared input or resize privileges. See [native viewers](VIEWER.md) for copy, local history, private input and host support.

## Discover and manage views

`info` and `terminal_info` report the implementation version, protocol, platform, absolute `nodePath` and `cliPath`, `runtimeId`, `runtimeDirectory`, `brokerRunning` and capabilities. An online broker also returns the effective `access` grant. MCP reports `writeEnabled`. When offline they report the local adapter without starting a broker. Use the same `VTB_RUNTIME_DIR` for all participants. The package declares the optional `vt-bridge` bin, so a user-approved local shim can run `vt-bridge info`. No global installation or process inspection is required.

On Windows, the broker launches a dedicated [Windows Terminal window or tab](https://learn.microsoft.com/en-us/windows/terminal/command-line-arguments) through the `wt.exe` app execution alias. The following example opens two views of the same PTY. Use another session ID in the second call for an independent shell and lease.

```powershell
$view = node src/cli.js open $session.id | ConvertFrom-Json
if ($view.state -ne 'attached') { throw $view.reason }
$tab = node src/cli.js open $session.id --tab-of $view.viewId | ConvertFrom-Json
node src/cli.js focus $view.viewId
node src/cli.js close-view $tab.viewId
```

The corresponding MCP tools are `terminal_attach({session, tabOf?, requestId?, readOnly?})`, `terminal_focus({viewId})` and `terminal_close_view({viewId})`. Use an attached bridge-launched view for `tabOf`. Repeated opens for the same session, surface kind, access mode and target window share one opening or attached view. Use `--read-only` or `readOnly: true` to request an observer. Supply a distinct `--request-id` / `requestId` for an additional view.

- `list` and `terminal_list` return an array with all sessions by default. Filter with `--status active|exited|lost|all` or MCP `status`. Active includes closing sessions. Each entry adds `viewerCount` and `views` with stable `viewId`, `sessionId`, `kind`, `state`, `primary`, `viewerPid` and available window identity.
- Open waits up to 12 seconds for an authenticated attach and renderer acknowledgement. Check `state`. A failed launch returns `failed` with a reason such as `LAUNCH_FAILED` or `ATTACH_TIMEOUT`. The PTY survives. An expired handshake cannot attach later. Inspect `opening`, `attached`, `failed` and `disconnected` records before retrying.
- Focus uses Windows PowerShell, UI Automation and [Win32 foreground checks](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setforegroundwindow). When available the helper binds a tab's runtime ID and window handle at launch so title edits and reordering do not retarget it. Check `focused` and `reason`. Windows can return `foreground-denied`. Unsupported selection, unavailable windows, restricted helpers and manual hosts return explicit negative results. No keystrokes are synthesized.
- `close-view` disconnects just the specified viewer. A manual viewer returns to its caller. A dedicated surface closes on normal viewer exit according to the host's close-on-exit settings. The bridge never kills the terminal emulator. Other views, PTY PID and owner persist.
- The broker can outlive a CLI or MCP client. If a short-lived client job would also reclaim an auto-started broker, run `node src/cli.js start --foreground` first in an approved persistent operator terminal. Keep that terminal open. If the desktop launcher is unavailable, use manual `attach`. No elevation, sandbox bypass or job breakaway is attempted.

## Agent CLI

Use the JSON responses to locate the session and obtain an input lease. Use a distinct agent name per client.

```powershell
$lease = (node src/cli.js acquire demo --agent agent-a | ConvertFrom-Json).lease
$lease | node src/cli.js line demo --lease-stdin --text "Get-Location; Write-Output ('DEMO_'+'DONE')" --until DEMO_DONE
node src/cli.js read demo
$lease | node src/cli.js text demo --lease-stdin --text 'Get-Loc'
$lease | node src/cli.js key demo --lease-stdin tab enter
$lease | node src/cli.js release demo --lease-stdin
```

Other operations:

- `read demo --since REV` returns changed rows when that revision is cached. `read demo --history 50` includes recent scrollback.
- `wait demo --text TEXT --timeout 10000` waits for literal visible screen text. Use distinctive output text to avoid matching command echo.
- Input operations accept `--expect REV` to reject input if the screen changed after a snapshot.
- `key` supports Enter, Tab, Esc, arrows, navigation and function keys, and Ctrl+A through Ctrl+Z.
- `text --stdin` sends ordinary PTY input from a pipe. It can be echoed and recorded. Keep credentials out of interactive commands.

### Observe after input

Omitting observation keeps the quick `{submitted, session, revision}` receipt. For `line`, `text` or `key` add an observation option, or supply `observe` in `terminal_input`. The extended receipt includes `beforeRevision`, `reason` and a full `snapshot` with the resulting revision, control state, screen and exit information.

| CLI | MCP `observe` | Result |
| --- | --- | --- |
| `--observe` | `{}` | `observed` on the next revision |
| `--until MARKER` | `{"text":"MARKER"}` | `matched` on a subsequent screen containing the literal |
| `--quiet 250` | `{"quietMs":250}` | `quiet` after a change followed by 250 ms without revisions |
| `--until-exit` | `{"exit":true}` | `session-exited` with the PTY exit status |

Choose one mode. `--timeout` / `timeoutMs` defaults to 10000 ms and accepts 1–300000 ms. Quiet must be positive and shorter than the timeout. Exit can also end a pending wait early. The observer never retries input or reacquires a lease. On `timeout` read the session and determine the outcome before taking another action. Use a unique marker absent from command echo and previous output. A revision, marker or quiet period alone cannot prove command success. Inspect the actual output, exit evidence or TUI state.

### One-use environment references

Register a secret through a trusted local pipe with `secret --stdin`. It accepts one nonempty UTF-8 line up to 8192 bytes and strips one trailing line ending. Only `ref` and `expiresAt` are returned. The broker holds the value in memory for up to five minutes. A validated spawn attempt consumes all references, including on launch failure. There is no MCP registration or value-reading tool.

For an authorized SOL session, the following PowerShell 7 example prompts locally. Set `$target` and `$account` to the approved non-secret identifiers. The [ipmitool manual](https://github.com/ipmitool/ipmitool/blob/master/doc/ipmitool.1.in) documents `-E`. The Windows `--wsl` option adds the referenced names with [WSLENV's `/u` flag](https://learn.microsoft.com/en-us/windows/wsl/filesystems) to the child environment.

```powershell
$ref = (Read-Host -MaskInput 'Operator password' | node src/cli.js secret --stdin | ConvertFrom-Json).ref
node src/cli.js new --name console --program wsl.exe --env-ref "IPMITOOL_PASSWORD=$ref" --wsl -- --exec ipmitool -I lanplus -H $target -U $account -E sol activate
```

For MCP use `terminal_create` with `program`, a non-secret `args` array, `envRefs: {"IPMITOOL_PASSWORD":"<one-use ref>"}` and `wsl: true` for WSL. Omit WSL forwarding for native programs. Repeat `--env-ref NAME=REF` for additional names. Treat unused references as sensitive capabilities. Never send actual passwords as arguments or tool inputs. Only use a trusted program that accepts environment credentials. The broker cannot change an existing interactive shell's environment, prevent the child from printing it, or hide it from privileged process inspection or descendants.

## Human priority

Viewing the session leaves the current agent lease intact. Interactive input takes over from an agent and invalidates its lease. Moving control between two human views requires explicit takeover. Observation follows the broker's disclosure policy. Changing control leaves the running process intact.

The attached user can use these keys:

| Input | Action |
| --- | --- |
| Any ordinary keystroke | Take control and forward the input |
| Ctrl+] then `g` | Hand off the current input context, including unfinished text |
| Ctrl+] then `t` | Take control without sending a shell keystroke |
| Ctrl+] then `d` | Detach from the session |
| Ctrl+] then `c`, `u`, `j` or `l` | Freeze for host copy, page up, page down or resume live display |
| Ctrl+] then `p` or `P` | Request private input or request safe disclosure |
| Ctrl+] then Ctrl+] | Send the literal control key |

After handoff, an agent obtains a new lease with `acquire` and reads the current screen before sending input. The first interactive viewer authorized to resize controls the PTY window size. Passive viewers never enter this election.

## MCP integration

The official MCP SDK provides a stdio adapter. The ten default tools cover discovery, snapshots, [captured output](OUTPUT.md), events, waiting, operation and secret reference status, audit and playback. See [client examples](CLIENTS.md) and [SSH transport](REMOTE.md). Enable writes only in an approved client configuration.

For smaller agent responses use [compact mode](CLIENTS.md#smaller-agent-responses) with `vt-bridge mcp --compact` or `vt-bridge --compact read UUID --since REV`. Guarded observations can return changes relative to the prior revision. Standard output stays available without the flag.

Example local MCP server configuration (adjust the absolute path to the checkout):

```json
{
  "command": "node",
  "args": ["C:/path/to/bridge/src/cli.js", "mcp", "--allow-write", "--agent", "my-agent"]
}
```

Write mode adds `terminal_create`, `terminal_acquire`, `terminal_renew`, `terminal_input`, `terminal_release`, `terminal_attach`, `terminal_focus`, `terminal_close_view`, `terminal_close` and `terminal_forget`. They use the same broker as the CLI and viewer.

The [Codex visible terminal skill](../codex/SKILL.md) includes managed-session routing and retains the native Codex terminal workflow. The bridge can be invoked through the ordinary CLI or an explicitly configured MCP adapter.

For Google Antigravity, see the [Antigravity integration](../antigravity/README.md) for a portable stdio MCP configuration example, skill, and optional rule built on this bridge.

## Lifetime and permissions

- The broker listens only on a local Windows named pipe or Unix domain socket. Its private runtime directory contains discovery metadata and separate per-principal credential files. Use a private runtime directory under your OS user account. `VTB_RUNTIME_DIR` can select an isolated instance for development or testing.
- The broker and PTY inherit the launching user's privileges and request no elevation. Known restricted Codex profiles are rejected. A write-capable MCP integration requires explicit operator configuration and must comply with the client's actual permissions. The bridge must never be used to route around denied sandbox operations.
- The input lease coordinates cooperative clients under the same authorized user. It is not OS-level isolation against arbitrary processes running as that user.
- `close demo` is the authorized local operator path. For a running PTY, `terminal_close` requires explicit user authorization, the exact session UUID, `confirm: true` and the current lease held by that MCP agent. Never use local control to override another owner. Close ends the PTY and its views. It waits up to five seconds and returns `status`, `exit` and `pending`. If pending, inspect the session or repeat the same close by ID. Already exited IDs are safe to retry.
- `stop` refuses active sessions. Preserve evidence before eviction, shutdown or explicit `forget SESSION_ID` / `terminal_forget({session})`. By default the broker retains the last 32 ended sessions. Only exited or lost sessions can be forgotten. Reusing a name never reuses an ID.

## Current capabilities and compatibility

The native viewer renders the structured text screen, colors and cursor. It supports bounded history, host selection, SGR cell mouse events and bracketed paste. Image and graphics protocols are unsupported. Use command-specific evidence for completion and check session exit separately. See [native viewer controls](VIEWER.md), [opt-in audit and recording](AUDIT.md), and [installation and acceptance](RELEASE.md).

Run `npm run test:protocol` and `npm run test:access` for the independent wire and authorization suites. Run `npm test` for the CLI, real PTYs and manual viewers, status bars, leases, observations, synthetic environment delivery, filtering, closure and official SDK stdio MCP tests. `npm run test:windows` also opens actual Windows Terminal windows and a tab, checks focus, detach, reopening, failure handling and the foreground broker. Keep the desktop free during that test. Typing or scrolling in a test viewer can take control. Tests create private temporary runtimes and use no remote hardware.
