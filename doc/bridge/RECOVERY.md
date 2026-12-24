# Recovering a live Windows PTY after broker failure

**English** · [简体中文](RECOVERY.zh-CN.md) · [Bridge guide](README.md)

Recovery is disabled by default. The Windows CI fixture uses a
disposable program to check PID continuity and an in-memory counter.
An ordinary viewer disconnect needs only another attachment to the live
broker. Use recovery when the original broker process has actually died.

## Before a run

Select a dedicated private runtime in an approved operator PowerShell. Set
the grace period **before** startup. A running broker keeps its old policy.

```powershell
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA 'VTB\lab'
$env:VTB_RECOVERY_MS = '300000'
vt-bridge start
vt-bridge info
```

Leave the variable unset or set it to `0` to disable recovery. Set an integer from 30000 through 3600000 milliseconds
to allow a local operator time to reclaim an orphaned console. Record the
session UUID, broker instance and local program PID when selecting the
original session. Recovery is limited to Windows sessions launched without
environment secret references. Keep sensitive jobs out of this optional
mode unless their policy allows the operator to reclaim them.

Only eligible sessions use Node's `detached` option for the Windows
helper. This avoids [libuv's parent-exit cleanup](https://github.com/libuv/libuv/blob/v1.x/src/win/process.c#L1046-L1085)
while retaining the broker's process handle and IPC channel. It does
not request Windows job breakaway or change an enclosing job's rules.

## After a broker crash

Run the following in a real local operator terminal with the original runtime
selected. Do not run a new copy of the original command.

```powershell
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA 'VTB\lab'
vt-bridge recover
$old = Read-Host 'Original session UUID'
vt-bridge recover $old
```

1. Compare `sourceSession`, `sourceInstance` and `pid` with the recorded
   identifiers. Discovery lists candidate registrations only. A source
   instance pin, if present, filters the results. The attach path verifies
   the new endpoint and instance before using its credentials.
2. The original helper may keep the actual process and PTY handles. It pauses
   forwarding and confirms the original owner PID is gone. Only then can it
   become a single-session broker in a fresh private directory below the old
   runtime. It uses the standard local pipe and authorization path. It never
   launches a replacement program, restores keys or accepts a new session.
3. The first local operator must attach before `claimBy` (UTC).
   The grace period begins at loss of the original helper control channel
   and includes private broker initialization. Expect `PRIVATE YOU`. This
   is a new screen model. Previously parsed text, terminal modes, unsaved
   capture bytes, subscriptions, old grants, input
   receipts and leases are unavailable. Output around the failure may be
   lost or temporarily blocked. An unfinished line can **still** be in the
   program. Inspect the current application and request a safe redraw if
   appropriate. Do not press Enter or replay a command blindly.
4. A confirmed attachment cancels the initial deadline. Detach with
   Ctrl+] then d. Reconnect with the original UUID through `recover`.
   For deliberate sharing, use the returned recovery runtime, **new**
   broker pin and **new** session UUID. Issue fresh, scoped grants. End
   private mode only when the application has cleared both buffers and
   history. Explicitly hand off with Ctrl+] then g.
5. The recovery broker ends when its PTY exits. If nobody claims it, the
   helper requests closure at the deadline. Failed recovery initialization
   also requests closure of the original native handle and waits for its
   exit notification. A closure without native exit evidence leaves the
   process outcome unknown. For an intentional close use
   the correct recovery endpoint and exact new session ID. Do not treat a
   lost connection as proof that a remote job has ended.

## Hard limits

A dead native helper, an OS shutdown, loss of the whole process tree or
a second crash of the recovery process cannot be repaired by reconnecting.
Windows can reclaim a job and all its children. VTB does not escape it.
A restart of the original broker gets a separate identity. Its
[managed bindings](BINDINGS.md) do not authorize the recovery runtime.

For work that must outlive a workstation reboot, use an approved
**remote** persistent runner before starting the job. If the remote host
already uses tmux, reconnect over normal, host-key-verified SSH and inspect
`tmux list-sessions`. Attach only to the verified existing session using
`tmux attach-session -t NAME`. Check its PID, markers and logs before
resuming. A new SSH connection is required. VTB cannot restore a TCP
connection, a dead remote process, or work that existed only on the
workstation.
