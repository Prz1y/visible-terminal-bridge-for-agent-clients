# Native terminal views

**English** · [简体中文](VIEWER.zh-CN.md) · [Bridge guide](README.md)

A **session** runs a program. A **view** lets you see or control it. Open a second view to watch an existing session. Create a second session to run a different program, such as [a serial console alongside SSH](SIT.md).

Run the examples in `bridge/` or the installed package root with Protocol 3 clients and the same runtime as the target. The example assumes an existing session named `demo`. Use its exact UUID when multiple names match. The viewer displays the broker's [structured screen](SCREEN.md).

## Open a window or tab

Choose one of these commands per terminal. The first lets you observe without sending input or changing the shared size. The second lets you take over when authorized.

```powershell
node src/cli.js attach demo --read-only
node src/cli.js attach demo
```

Each command runs in its own interactive terminal. A manual attachment
also works in an existing interactive host, including a local agent
client's terminal. On Windows, a caller with `open` permission can request
a dedicated Windows Terminal window or a tab there.

```powershell
$a = node src/cli.js open demo | ConvertFrom-Json
if ($LASTEXITCODE -or $a.state -ne 'attached') { throw 'Check the demo session and window' }
$watch = node src/cli.js open demo --tab-of $a.viewId --read-only | ConvertFrom-Json
if ($LASTEXITCODE -or $watch.state -ne 'attached') { throw 'Check the host window and tab' }
node src/cli.js list
node src/cli.js focus $watch.viewId
node src/cli.js close-view $watch.viewId
```

The Windows broker looks for an explicit absolute path to `wt.exe` in `VTB_WT_PATH`, then the WindowsApps alias, then absolute local directories on `PATH`. Set the override before starting the broker. The host can still deny foreground focus.

## Create and open together

This command creates a new session. It requests a window and keeps the final screen on an error. If the window fails, save `$task.id` and open that existing session with `node src/cli.js open $task.id`.

```powershell
$task = node src/cli.js new --name task --attach --hold-on-exit onError | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the session list before retrying' }
if ($task.attachError) { $task.attachError } else { $task.view }
```

To run another program in a tab, use `new --attach --tab-of $task.view.viewId` after the first window attaches. To watch the **same** program, use `open $task.id --tab-of $task.view.viewId --read-only`.

Set `VTB_AUTO_ATTACH=1` (or `true`) for a default on CLI `new` and
MCP `terminal_create`. The CLI flags `--attach` and `--no-attach`
override that default. A stdio MCP configured with `--auto-attach`
enables it even when the environment is set to false. An explicit
MCP `attach: true` or `attach: false` overrides the configured default.
The disabled values are `0` and `false`. With attachment enabled the
`attachOptions` object accepts `tabOf`, `readOnly` and `requestId`.

A successful create always reports the PTY. If requested, `view`
reports a completed attachment or `attachError` contains its diagnostic.
An unsupported host or failed attachment can leave a live PTY. Inspect
its exact session ID and use `open` to try again. Retrying the same
creation `operationId` reuses the original creation and attachment
receipt. Use `list` for the current view state. Creating and opening
a view does not acquire input control.

## Hold on exit

Use the optional `create.holdOnExit` policy (CLI `--hold-on-exit`).

| Value | Bridge-launched windows after natural termination |
| --- | --- |
| `never` (default) | Detach. |
| `onError` | Keep the last screen for a nonzero or signaled exit or lost PTY. |
| `always` | Keep the last screen for any natural exit or loss. |

With the applicable policy, a fast-exiting process can finish before its
window attaches. The viewer then opens on the final frame in read-only mode.
Existing manual viewers keep their final screen on natural termination.
Every retained view is read-only, and any explicit session close detaches
its views. An active interactive privacy session detaches on exit, keeping
its terminal content restricted. For private environment-reference sessions,
the existing authorized local operator can view the final frame. Private
scrollback and copy mode remain unavailable.

The broker retains at most `VTB_RETAIN_VIEWS` (default 16) automatically
held windows across all exited sessions. An oldest eligible held window
detaches when the limit is reached. An attached tab host needed by an
opening tab is protected. Every session retains its own independent
`VTB_MAX_VIEWS` bound, and manual viewers are outside the automatic hold
queue. Check `HELD_VIEW_LIMIT` in the detached view's reason. The separate
session retention limit still applies to the final screen.

In an exited view, the status row displays the exit code or PTY-loss state
and its local time. Use the wheel or **PgUp/PgDn** to review authorized
history and **Ctrl+] c** for copy mode. **Esc** returns to the final screen.
Press **Enter**, **q**, or **Ctrl+] d** to dismiss the final view
(Enter and q are ignored while browsing in copy mode). Other keys,
mouse events and paste cannot send input or resize the PTY.

## Identity and size

- For a manual observer, request `role: "observer"` at `hello`, then
  `attach` with the exact session ID. The broker intersects the credential
  grant with observer permissions. A viewer needs `read` and `attach`.
  Local history also requires `history`. A viewer without `human-input`
  cannot become primary, resize, take over or grant control.
- For a desktop observer use `open({session, readOnly: true})`. A normal
  read-only window uses an observer connection. An environment-reference
  session can instead bind an authorized local operator to a read-only
  launch. The broker enforces its interaction restriction independently of
  the login role. A pending launch rejects a mismatched authentication mode.
  The default on a running session is interactive. Reuse keys include
  mode, takeover policy, session, surface kind, target window and request ID.
- Match the short session ID and full view ID in the title to `list`. The
  broker uses the unique launch title to bind a Windows Terminal handle,
  process ID and UI Automation tab ID. A view can render successfully
  even if Windows does not expose all three identifiers.
- The first connected interactive viewer with `resize` controls the PTY.
  It reserves one row for status. A successor takes over with its own last
  dimensions. Other terminals show the upper left of the same grid,
  clipped at cell boundaries or padded. A clipped or hidden cursor stays
  hidden. An observer cannot set the shared size even if it is the only view.
- `opening` lasts through the render handshake. `attached` means the viewer
  acknowledged rendering. While opening, input and takeover requests are
  unavailable. Ctrl+] d still detaches, and a resize during opening is
  applied after acknowledgement. Check `reason` on `failed` or
  `disconnected`. A lost connection leaves the outcome unknown. Check the
  broker instance and session ID, then attach again if the session is alive. No input is
  replayed. Explicit process exit and loss of PTY ownership are distinct.

## Windows focus

`focus` and `terminal_focus` require the original window, process and tab.
They can follow a renamed or reordered tab within its window. They never
choose a replacement by title or position. The bridge waits briefly for a
minimized window to restore and for the requested tab to become selected.
It skips activation if the window is already in front or the foreground
changed during setup.

Check `focused` and `reason` on each request. A successful response means
the exact tab was selected in a visible, non-minimized foreground window
at the final check. Focus does not acquire input control.

- `foreground-denied` means the tab was selected but its window was not in
  front or was minimized. The bridge requests three taskbar flashes. Click
  the matching Windows Terminal window and check the view ID before typing.
- `tab-selection-unsupported` means the original tab could not be identified
  or its selection could not be confirmed. Select the tab manually.
- `window-unavailable` means the window could not be identified or restored.
  Check the view state with `list` before opening another view.

## Automatic takeover

Human input has priority by default. With `VTB_AUTO_TAKEOVER=1` or no
setting, typing in an interactive view takes over immediately from an
agent. Set `VTB_AUTO_TAKEOVER=0` to require **Ctrl+]**, then **t** while
an agent holds the lease. Wait for `YOU` before typing. A blocked key,
interrupt, paste or mouse report is discarded. No held input is replayed.
The guard also applies before entering private mode. When the lease expires
or is released, the first ordinary key works immediately.

- Put the setting in the existing CLI environment or Node env file used
  for `open` or manual `attach`. For a stdio MCP client, use its existing
  server environment, for example `"env": { "VTB_AUTO_TAKEOVER": "0" }`.
  Restart only that adapter to reread an edited environment. New views use
  the setting. Detach an older view if it is no longer needed.
- A broker started with the value `0` requires the shortcut in every new
  interactive view, including when the broker was auto-started. For a
  per-client preference, start the shared broker with the default first.
  Unset the option or set it to `1` to use the default on new views.
- No change to read-only access, private input or explicit human handoff.
  Another human view continues to require an explicit takeover.

The protocol accepts optional `autoTakeover: false` at open or manual
attach. The broker binds it to the view and reports the restriction in
the open/attach response. Repeated open requests reuse only matching
policies. Clients omit this field by default. Use matching versions
for the opt-out. Do not retry with a weaker setting if an older broker
rejects the request.

## Wheel history

Scroll up in the terminal to see earlier output. With `history` permission,
the first upward turn freezes up to 1,000 lines of scrollback in this view.
Each reported step moves three lines. Other viewers and the program keep
running. The status bar shows `History` and the distance from the frozen
screen. Scroll back to the bottom or press **Esc** to see the latest output.
Typing while browsing stays local. If the PTY exits or is lost during review, a retained manual or automatic
attachment leaves the frozen view and shows the last available screen. A lost PTY has no confirmed exit code.

Press **Ctrl+]**, release it, then press **c** to switch to copy mode at
the current position. This turns off mouse reporting so you can select text
with the host. The same shortcut works directly from the live screen.
Use **PgUp/PgDn** to page through history and **Esc** to return live.
The host handles copying to the clipboard. These shortcuts also work when the host lacks wheel browsing.

Wheel browsing requires SGR mouse reports and the normal screen buffer.
Private sessions and alternate screens do not expose scrollback. Horizontal
wheel movement is ignored. Wheel reports never go to the PTY, even when
you control a TUI.

On Windows, older Node builds such as Node 20 can discard mouse reports in
raw mode. The viewer uses Windows PowerShell once on those builds to enable
VT input on its own console handle. If that check fails, the keyboard still
works. Use **Ctrl+]** then **c** and **PgUp/PgDn** when you see
`Wheel unavailable`. This does not change Windows Terminal settings.

## Keyboard and disclosure

The bottom row shares one prefix across two shortcuts. In
`Ctrl+] c Copy  t Take over`, press **Ctrl+]**, release it, then press
**c** to enter copy mode or **t** to take control. When you have control,
`g Hand off` replaces `t Take over`. Narrow windows prioritize the owner and
the control shortcut. A trailing `~` marks a shortened name.
`YOU` means this view can type, `HUMAN` means another human owns the input
and `HUMAN OFFLINE` means that writer disconnected. A read-only view
offers history instead of takeover. Private views keep the `PRIVATE` label.

Press **Ctrl+]**, release it, then press one key. The row expands to show
the available commands while it waits for that key.

| Key | Effect |
| --- | --- |
| `c` | Freeze locally and disable mouse reporting. Select text and use the host's copy command. |
| `u`, `j` | Page up or down through up to 1,000 permitted scrollback lines. Page Up and Page Down also work while frozen. |
| `l` | Resume live display. Escape does the same while frozen. |
| `d` | Detach just this view. |
| `t` | Take human control without typing into the PTY. |
| `g` | Hand off the current input context, including any partially edited line. The next agent must acquire and read the screen. |
| Ctrl+] | Send a literal Ctrl+] to the program. |
| `p` | Request private input with the `private-input` permission. Wait for confirmation before typing. |
| `P` | Request safe disclosure or cancel an unconfirmed private request. |

For [miniterm](SIT.md#serial-console), use `Ctrl+] d` to leave the client connected. To exit miniterm with its default shortcut, first take control, then press `Ctrl+]` twice. The first key starts a VTB shortcut and the second sends a single literal key to the client.

Watching, copying and paging leave the agent lease intact. While frozen,
ordinary typing stays local. In an interactive live view, actual keyboard
input or a deliberate supported mouse event takes control from the agent by default.
Another human writer requires an explicit takeover. A handoff sends no
Enter, interrupt or line editing commands. The status bar reports ownership,
a disconnected writer, expiry and private mode.

Private input is marked on each submission and checked by the broker
against the active view. A failed entry request holds further typing until
retry or explicit cancellation. A disclosure boundary clears the viewer's
local copy and invalidates outstanding history. Existing observers see a
suspension notice. The broker may deny a fresh attachment during privacy.
Exit requires a trusted program to clear the screens and history. A
`PRIVATE_RESIDUE` result keeps access restricted. The viewer never copies
text to the OS clipboard itself. Host clipboard history, logs, screen
recordings and data already disclosed outside the viewer remain under
the operator's control.

## Terminal support

- The screen uses structured glyphs, widths, colors and styles. Scrollback
  is text. The host font and Unicode support determine final glyph appearance.
- Tab, Enter, Escape, Ctrl+C and arrows follow the current application's
  input modes. Host shortcuts can intercept key combinations. Focus reports
  and device replies do not take control. Only the broker answers application
  terminal queries. A lone Escape is sent after 30 ms. A continuation
  arriving later cannot be distinguished from new typing. Partial CSI and
  SS3 sequences wait for completion, including isolated Alt+[ or Alt+O
  when the host encodes them as those prefixes.
- A host supporting bracketed paste encloses each paste. The viewer preserves
  the markers only when requested by the application. Embedded prefix bytes
  remain data. A paste spanning an ownership change is discarded, including
  when its opening marker was split across reads. Pastes over 1,048,576
  UTF-16 code units are rejected. A host that sends plain keystrokes cannot
  distinguish a paste from typing.
- Supported mouse reports use SGR cell coordinates in VT200, drag or any-event
  tracking. The viewer handles [wheel history](#wheel-history) locally and
  ignores idle pointer motion and the status row.
  The viewer disables alternate scrolling (mode 1007) so Windows Terminal
  does not turn wheel movements into arrows.
  On normal cleanup the viewer enables mode 1007, the Windows Terminal
  default. It does not detect a prior custom setting. A forced process
  termination can skip cleanup. A host that still sends arrow keys cannot
  be distinguished from a keyboard.
  Legacy byte mouse encoding, pixel reporting, image protocols, graphics
  and extended keyboard negotiation are outside this viewer's support.
  No forwarding of arbitrary application OSC strings occurs.

Run `node test/viewer.js` for isolated renderer and controller checks,
`npm test` for the native PTY and CLI path and `npm run test:windows` on a
free Windows desktop for real window and tab lifetime checks.
