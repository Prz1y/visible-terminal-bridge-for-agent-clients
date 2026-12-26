# Audit journal and offline playback

**English** · [简体中文](AUDIT.zh-CN.md) · [Bridge guide](README.md)

## Operator configuration

Both switches default to off and can be enabled independently. A local
operator selects them in the **broker** environment at startup. Existing
brokers keep their original settings. Enable both for a timeline that
includes screen frames and input decisions. Change the startup settings
when the runtime is idle and can be restarted safely.

| Variable | Effect |
| --- | --- |
| `VTB_AUDIT=1` | Record authenticated session access, lifecycle, control, privacy and input decisions. |
| `VTB_RECORDING=1` | Record structured viewport checkpoints and deltas, control changes, privacy transitions and lifecycle. |
| `VTB_AUDIT_BYTES` | Maximum segment size in bytes, default 4194304. |
| `VTB_AUDIT_FILES` | Number of sealed and current segments to retain, default 4. |

The segment size and file count must be positive integers. The default
quota holds about 16 MiB of journal segments across all sessions in the
runtime. For long tests, plan export before segments rotate.

When several conversations share a credential, decision records for calls
with a conversation UUID carry a `conversationTag`. The broker derives
this opaque tag with an in-memory key scoped to this instance and the
session and principal IDs. It does not record the conversation UUID.
Tags distinguish cooperating conversations within that scope only. Use
separate credentials for independent access and revocation. Online CLI and
MCP readers negotiate `logs.details`. Raw clients must request
`details: true` for tags. Older requests receive the original fields.

Inspect `ping.health.audit` or online `info.health.audit` for `metadata`,
`recording`, `pending`, `dropped`, `evicted` and `error`. Pending counts
in-flight records. A PTY never waits for the journal. One asynchronous writer
accepts up to 512 outstanding records and 8 MiB. Queue overflow or an
oversized single record increases dropped and invalidates recording bases.
After a storage error the writer stops for this instance, sets
`AUDIT_WRITE_FAILED` and reports a gap. An ordinary append confirms an OS
write, without a power-loss durability guarantee. A crash can leave a
partial last line. Treat it as a gap and retain earlier complete lines.

The broker exclusively creates `audit-<brokerInstanceId>-<sequence>.jsonl`
under its [private runtime](ACCESS.md) with inherited Windows permissions
or Unix mode 0600. No client supplies a pathname. Rotation occurs at the
size limit or on the first new record after one hour. Old segments in this
dedicated namespace, including those from earlier instances, count against
the file quota when new segments are created. A clean stop flushes pending
writes and leaves the journal.
The current instance indexes only its own retained, successfully appended
records. Previous files are available to the local operator offline.

## Grants and export

The session-scoped `logs` method requires `read` and `audit`. For content
also grant `history` and `recording` explicitly. Use the observer or agent
role. The effective grant still applies to each session and view.
Private interaction denies recording queries while restricted. Metadata
remains available to authorized readers. Forgetting a session removes its
UUID from explicit session grants, so export before forgetting. The local
operator can use the exact UUID for retained records in the same instance.

Request `logs({session, after: 0, limit: 50, recording: true})` for the
recorded timeline, including enabled metadata. Omit `recording` for a
metadata-only page. If only recording is enabled, the metadata-only stream
returns an empty page even though a recording can include lifecycle and
control records. Use CLI `logs SESSION_UUID` or MCP `terminal_logs` for
metadata, and CLI `logs SESSION_UUID --recording` or MCP `terminal_replay`
for a recording. The response is
`{status, entries, next, more, gap}`. A disabled stream returns an empty
page and the current status. Limit is 1–100. Pages also stop below the
protocol frame limit. For additional pages, pass `next` as `after` and
keep the same session, instance and stream selection. An empty page can
precede pending writes. After the session finishes, check pending before
final export. `gap` conservatively signals possible loss from eviction,
dropped entries or a cursor ahead of this broker. It can include loss on
another session. Inspect the sequence chain on the recorded timeline for
session-specific discontinuities.

Use the exact session UUID for exports. With `vt-bridge logs SESSION_UUID --recording --jsonl`,
stdout contains one JSON object per line, and stderr contains the page
receipt with `status`, `next`, `more` and `gap`. Keep that receipt separately
and request subsequent pages with `--after`. Append entries in sequence
order to a UTF-8 JSONL file under a protected destination. Never share a whole runtime file with a delegated reader. It can contain
other sessions and content beyond their grants. Export carries exactly the
view of the requested stream, including view-ID filtering. No RPC reads
arbitrary files or diagnostic logs.

## Event and privacy rules

The JSON Schema for `success.logs` defines version 1 entries. `sequence`
orders all journal records in this instance. `previous` links consecutive
records for the same session, including screen records skipped in a
metadata-only query. Neither is a transport event number. Every record has
a UTC timestamp, runtime, instance, session, and control generation.

* `connection` associates the first authorized use of a session with the
  authenticated connection and later disconnect. One connection may use
  many sessions. Session access ends at forget. Inventory and log reads
  alone do not register a session connection.
* `lifecycle` carries the actual broker transition, actor where known,
  optional view, reason and confirmed exit. `lost` has no confirmed exit.
* `control` tracks the owner, principal, view, disconnect and expiry state.
  `decision` carries the arbiter's action, outcome, reason and operation ID.
  Keep queued, sent, submitted, cancelled, rejected, duplicate and unknown
  distinct. These decisions describe VTB input arbitration and submission.
  Use the separate command receipt or application evidence to judge the
  executed command.
* `privacy` marks pause and resume. An environment-secret session starts
  paused. An interactive private interval suppresses capture until the
  disclosure policy permits a clean full screen again. The program could
  print a value later outside that interval. Previously recorded segments
  and saved copies stay on disk until their ordinary retention or operator
  cleanup. Use content recording only with trusted programs and authorized data.
* `screen` carries the [structured viewport](SCREEN.md) and dimensions.
  Rendering can coalesce writes. Each session's first capture in a segment
  is full. Metadata excludes input, arguments, environment, operation
  payloads, credentials, lease values, secret references and screen content.

One submission decision from `node test/audit.js` using its synthetic
backend. The test checks the exported timeline against the JSONL on disk.

```json
{"version":1,"sequence":8,"previous":7,"at":"2026-12-23T01:41:31.881Z","runtimeId":"aaaaaaaaaaaaaaaaaaaaaaaa","brokerInstanceId":"c8a124a8-a286-4748-bb21-e0b477e3fab1","sessionId":"5c3cfbd6-850b-459d-95fe-eee943ad3c60","generation":1,"event":"decision","action":"input","principalId":"07e4a964-ace1-4570-8487-191f9591b9f2","viewId":null,"operationId":"765ecabe-2ac2-4b54-a755-6c064b3e2a41","reason":null,"outcome":"submitted"}
```

## Offline consumer

From the installed package root or the source `bridge/` directory, use an
ordered UTF-8 JSONL export for a single session and instance. For an
operator-owned multi-session segment add `--session SESSION_UUID` to
select one session. Feed the file directly to the consumer to preserve
its encoding.

```sh
node src/replay.js < recording.jsonl
```

From PowerShell, a native input redirection works as follows.

```powershell
cmd.exe /d /c "node src/replay.js < recording.jsonl"
```

The consumer emits JSONL with `paused`, `gap` and a reconstructed full
screen on each usable screen event. A missing base clears the model until
a full screen. Privacy clears the model immediately. Mixed instances,
out-of-order entries, malformed records and content during a known pause
stop playback. It never connects to IPC, creates a PTY, executes input,
forwards terminal commands or restores remote work.

For a [SIT test record](SIT.md), keep the session UUID, instance, journal
receipts and the relevant [output logs](OUTPUT.md). A recording may coalesce
viewport changes. The separate command logs or source-side log file provide
command output, and the actual test result provides the hardware evidence.

From the source checkout's `bridge/` directory, `npm run test:audit` runs
the storage, privacy, grants and reconstruction tests, including a
synthetic workload in a real PTY and a separate offline playback process.
