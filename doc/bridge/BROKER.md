# Running and upgrading a user broker

**English** · [简体中文](BROKER.zh-CN.md) · [Bridge guide](README.md)

Use matching broker and client builds with Protocol 3. Select one dedicated
private `VTB_RUNTIME_DIR` under a trusted parent, or use the account default.
On Windows the default is `%LOCALAPPDATA%\VisibleTerminalBridge` (under the
home directory if LOCALAPPDATA is unavailable). On Unix it is
`$XDG_RUNTIME_DIR/visible-terminal-bridge-UID`, falling back to the system
temporary directory if XDG_RUNTIME_DIR is unset. The exact resolved path is
`info.runtimeDirectory`. All local participants must select the same runtime.
Keep `VTB_CREDENTIAL_FILE` and `VTB_SSH_HOST` unset in the local operator
environment. Give other clients individual [grants](ACCESS.md).

## Start and check

In an approved, persistent user terminal, use the installed CLI. The source
`bridge/` directory and the installed package root also allow running
`node src/cli.js` directly.

```sh
vt-bridge start --foreground
```

Keep this terminal open. It prints the authenticated ping and runs the
broker there. In a second terminal under the same user, select the same
runtime and check its identity and active sessions.

```sh
vt-bridge info
vt-bridge list --status active
```

Compare `runtimeId`, `brokerInstanceId` and `health.pid` with the ping.
`info` also includes the serving version, protocol, platform, Node and CLI
paths, negotiated capabilities and local or SSH transport. Check the actual
serving CLI path when several installations are present.
The CLI and MCP accept an optional `VTB_BROKER_INSTANCE_ID` environment
pin across invocations. A pin disables automatic replacement. Set it to
the verified UUID before sensitive operations. Use exact session IDs.
Names are local lookup conveniences and may be reused.

`start` without the flag reuses a healthy broker or tries detached startup.
Authorized local creation and secret registration can also start one.
Delegated credentials cannot start a broker. The client requires a verified
handshake. A positive ping proves availability at that instant. A desktop job
or sandbox can still reclaim the process on client exit. Recheck from an
independent terminal. On `BROKER_START_FAILED`, inspect the private
`broker.log` and use the foreground path with operator approval. No system
service, elevation, sandbox change or job escape is involved.

| Observation | Meaning and action |
| --- | --- |
| `health.status=ready` | Authenticated live instance. Check `startedAt`, `launch`, limits and `lostBrokerInstanceId`. |
| `offline` | No published registration. Discovery shows the local adapter and a null instance ID. |
| `unavailable` | A registration exists. `OWNER_EXITED` means the recorded PID is absent. `ENDPOINT_UNREACHABLE` leaves ownership unresolved. `lastBrokerInstanceId` identifies the old record only. |
| `STALE_INSTANCE` | Discovery, selection or request guard disagrees with the endpoint. Recheck from an unpinned operator terminal. |
| `UNSUPPORTED_VERSION` | This client requires Protocol 3. Finish the older broker's work and use its own CLI to stop it before upgrading. |
| `UNSAFE_RUNTIME` or `INVALID_REGISTRATION` | Stop using this directory until ownership, file types, ACLs and the running instance are reconciled. Do not delete live files. |

Windows reports the failed PowerShell verification stage. Runtime
preparation allows up to 30 seconds for Windows PowerShell to start on
a cold host. A connecting client allows 10 seconds for PowerShell startup.
The script emits a readiness line before checking permissions. Preparation
and client verification each have 6 seconds after readiness. Pipe sealing
keeps its 6-second total deadline. A detached launcher prepares the private log directory first.
After spawning the broker, it allows 50 seconds on Windows for registration
publication (30 seconds of PowerShell startup, 6 seconds each for runtime
preparation and pipe sealing, and 8 seconds for ordinary broker startup).
A connection attempt started within this time has its usual verification,
connection and hello deadlines. On Unix the publication wait is 8 seconds.
The readiness signal grants no access. Any timeout or failed check blocks
startup or the connection.

## Ownership and failure

Only one broker can publish a runtime. Windows first acquires the exclusive
named pipe and seals it. This serializes crash cleanup. Unix first claims
the directory because a dead listener can leave a socket path. The private
`broker.owner` directory is initially installed by atomic rename with one
PID/UUID marker. Contenders can reclaim only the exact old marker after
its PID is confirmed absent. If a claimant crashes during cleanup, the
previous record can remain under the failed claimant's marker. The next
claimant verifies both recorded PIDs are absent, then resumes cleanup of the
previous record. A reused or inaccessible PID blocks automatic takeover.
Reclamation checks identity and scope against local metadata. A Unix socket
must be an owner-private socket matching the recorded device and inode, and
refuse a connection. The broker records that identity as soon as it verifies
its own bound socket. An interruption before the identity was recorded
leaves the socket's ownership unresolved. Issued files must match the
previous principal IDs. No PID from disk is killed. No screen or command is restored.

Each start creates a fresh UUID. A restarted broker reports a displaced
instance in `health.lostBrokerInstanceId`, starts with an empty registry and
rejects old guarded requests. Old sessions, credentials, views and leases
cannot cross the restart. An old session UUID without a guard is missing
or outside the new grant. A client disconnect alone leaves the local PTY,
child environment and running programs with the original broker. Losing
a reply leaves the action's outcome unknown. Keep the original operation
ID and inspect the [input receipt](INPUT.md#once-per-logical-action) before
deciding on further input. Use the separate [create operation ID](INPUT.md#once-per-terminal-creation)
to identify a launch.

| Session state | Evidence and permitted cleanup |
| --- | --- |
| `running` | Native spawn returned a PID. A viewer may attach, detach or reconnect. A program can still fail immediately. |
| `closing` | An explicit close was requested or final output is draining after native exit. A close call waits up to five seconds, then reports `pending: true` if still closing. A duplicate waits without a second kill. |
| `exited` | Local PTY exit observed. See `exit`, `exitedAt` and the final screen. |
| `lost` | PTY ownership ended without exit evidence. See `lostAt`. The last available screen remains readable. `exit` stays null. |

The CLI and MCP close receipt includes `closeRequested: true` to identify
this call's request. Check `pending`, the current session status and the
original native `exit` independently. If the native close request fails,
the session may return to `running` with a `close-failed` lifecycle event.

`createdAt` and end times are UTC. All records describe the program
launched on the broker host. Both `sshConnection` and `remoteTask` remain
`unknown`. For SSH or SOL inside the PTY, verify the actual remote target
and its test result independently. See the [SIT guide](SIT.md). The
`list` response includes `createdBy` for the authenticated creator (null
for a recovered session). Optional public `creationContext` labels are
returned only on opted-in `list --creation-context` or equivalent MCP
requests. They describe declarations at creation and may become stale.

## Separate recovery options

A fresh broker does not restore PTYs by replaying history. With
[Windows recovery](RECOVERY.md) enabled before a crash, a surviving
ConPTY helper can expose the same running child in its own private runtime.
Only a local operator may reclaim it. No other host receives that control.
[Managed bindings](BINDINGS.md) separately reissue approved credentials
in the original runtime when it starts. A fixed instance pin still blocks
a changed endpoint. Neither option automatically restarts a remote task.

## Capacity and upgrade

Set positive integer limits in the operator environment before startup.
Effective values appear in `health.limits`.

| Variable | Default | Scope |
| --- | ---: | --- |
| `VTB_MAX_SESSIONS` | 32 | Starting, running and closing PTYs per broker |
| `VTB_RETAIN_SESSIONS` | 32 | Exited and lost records, oldest completion removed first |
| `VTB_MAX_VIEWS` | 16 | Opening and attached views per session |
| `VTB_RETAIN_VIEWS` | 16 | Failed and disconnected views per session, and the global cap for automatically held exited windows. Oldest eligible views are removed first |

An active limit rejects new work. Retention never terminates a live PTY.
Forgetting or evicting an ended session discards its screen and views.
Capture evidence promptly. Manual viewers can inspect a natural exit until
detach or record removal. For automatically opened Windows Terminal views,
select `--hold-on-exit onError` or `always` at creation if the final screen
needs to remain visible. The default is `never`. Explicit close ends all
views for the session. See [view retention](VIEWER.md).

1. Notify participants. Compare the serving version, protocol and absolute
   CLI path with the intended build. Keep any separate test runtime isolated.
2. Keep using the matching old CLI. Wait for active work to exit or obtain
   authorization for each explicit close. Preserve required evidence.
3. Run `node "OLD_CLI_PATH" stop` with the old CLI. Starting, running and
   closing sessions block stop. Verify shutdown with the matching old
   client. In particular, a Protocol 2 registration is rejected by
   Protocol 3 clients before authentication.
4. Start the new build in the approved user terminal. Check Protocol 3
   and the new instance identity, reissue ordinary grants, check managed
   bindings and replace old pins. Restart persistent adapters using the
   new installation paths.

From the source checkout's `bridge/` directory, run `npm run test:broker` for the isolated two-client race, real viewer,
MCP disconnect, retained records, malformed replies, forced broker failure
and interrupted claim recovery. Windows tests also exercise delayed detached
startup and verify native helper loss separately from broker loss.
