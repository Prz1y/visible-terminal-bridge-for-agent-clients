# Running and upgrading a user broker

**English** · [简体中文](BROKER.zh-CN.md) · [Bridge guide](README.md)

Use matching broker and client builds. Select one dedicated private
`VTB_RUNTIME_DIR` under a trusted parent, or use the account default.
All participants must select the same directory. Keep the operator's
`VTB_CREDENTIAL_FILE` unset. Give other clients individual [grants](ACCESS.md).

## Start and check

From `bridge/` in an approved, persistent user terminal, run

```sh
node src/cli.js start --foreground
```

Keep this terminal open. It prints the authenticated ping and runs the
broker there. In a second terminal under the same user, check

```sh
node src/cli.js info
node src/cli.js list --status active
```

Compare `runtimeId`, `brokerInstanceId` and `health.pid` with the ping.
`info` also includes the serving version, platform, Node and CLI paths.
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
a reply leaves the action's outcome unknown. Never resend automatically.

| Session state | Evidence and permitted cleanup |
| --- | --- |
| `running` | Native spawn returned a PID. A viewer may attach, detach or reconnect. A program can still fail immediately. |
| `closing` | Close was requested or final output is draining. Close waits up to five seconds, then reports `pending: true` if still closing. A duplicate waits without a second kill. |
| `exited` | Local PTY exit observed. See `exit`, `exitedAt` and the final screen. |
| `lost` | PTY ownership ended without exit evidence. See `lostAt`. The last available screen remains readable. `exit` stays null. |

`createdAt` and end times are UTC. All records describe the launched local
program. Both `sshConnection` and `remoteTask` remain `unknown`. Neither a
live shell, a closed local SSH process nor a broker restart can establish a
remote result. Check remote evidence separately before taking further action.
Optional `creationContext` labels supplied by the creator are available through
opted-in `list` requests for public sessions. They describe declarations at
creation and may become stale during the PTY's lifetime.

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
detach or record removal. Explicit close ends the session's views.

1. Notify participants. Compare the serving version and paths with the intended build.
2. Keep using the matching old CLI. Wait for active work to exit or obtain
   authorization for each explicit close. Preserve required evidence.
3. Run `node src/cli.js stop` with the old CLI. Starting, running and closing
   sessions block stop. Verify shutdown and registration removal.
4. Start the new build in the approved user terminal, check the new identity
   and reissue ordinary grants. Check managed bindings and replace old pins. This also applies to the earlier
   protocol 2 candidate with no instance UUID.

Run `npm run test:broker` for the isolated two-client race, real viewer,
MCP disconnect, retained records, malformed replies, forced broker failure
and interrupted claim recovery. Windows tests also exercise delayed detached
startup and verify native helper loss separately from broker loss.
