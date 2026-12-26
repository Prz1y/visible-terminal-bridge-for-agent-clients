# Connect a CLI or MCP client

**English** · [简体中文](CLIENTS.zh-CN.md) · [Bridge guide](README.md)

Use the installed `vt-bridge` bin or `node src/cli.js` from the package root. Connect
with the same runtime, assigned [grant](ACCESS.md) and approved permissions for
all operations. Pick a dedicated credential for every logical client. Use the principal ID to check identity. Display names can repeat. The local operator default is powerful.
CLI commands normally use a fresh connection. An MCP process lazily reuses up to
eight authenticated IPC or SSH connections, with one invocation exclusively
using each connection. Additional concurrent calls wait for a slot. Cancellation
closes only the affected connection, including its pending waits or subscription.
A closed or revoked connection must authenticate again on a later call. Inspect
the session and operation status after lost replies. The adapter never replays
submitted requests.

## Sharing a client across conversations

Use a stable, unique [conversation UUID](INPUT.md#sharing-a-client-across-conversations)
for each chat sharing an application. Check `access.requireConversation`
for the [shared agent policy](ACCESS.md#shared-agent-grants). In 0.4.0
an operator may opt in with `--require-conversation`. Missing IDs on the
covered agent calls return `CONVERSATION_REQUIRED`. Include the ID
on creation when `create.conversationId` is available and across all lease, handoff read,
write and receipt calls. Save the original lease before sending input.
A second acquire cannot retrieve it. Local operators can select
[managed bindings](BINDINGS.md) to reissue an approved policy on startup.
[Windows recovery](RECOVERY.md) is a separate opt-in for eligible surviving
PTYs. Neither option authorizes automatic input replay.

## Select one session

1. Read `info` or `terminal_info`. Verify the intended local or [SSH endpoint](REMOTE.md),
   `runtimeId`, `health.status`, `brokerInstanceId`, effective `access` and
   advertised methods. Pin the verified UUID with `VTB_BROKER_INSTANCE_ID`.
   Online `transport` is `local` or `ssh` for this authenticated call. An SSH
   endpoint returns `sshHost` and paths on its host. This confirms a relay
   connection only. A shell may run its own SSH client and the broker has
   no reliable signal about that login or remote tasks. Check each target
   independently. Only use local paths for local tools.
2. Use `list --status active` and snapshot the exact UUID. Check machine
   identity, occupancy, prompt or TUI and control before sending input. An
   attached read-only view is for observation. `attach` runs in the current
   interactive terminal. `open` / `terminal_attach` requests a desktop view.
3. Obtain a lease for the intended principal, read the screen again after
   every acquisition and pass the current generation. Renew before expiry while
   authorized. A successful submission confirms local input. Verify remote
   exit codes separately. On human takeover stop writing. Wait for explicit
   grant before obtaining a new lease. Leave unfinished input intact.

For session identification when creating a PTY, `new --target LABEL --remote-task LABEL`
and MCP `terminal_create` with `creationContext: {target, remoteTask}` accept optional
public creation labels. Inspect them with `list --creation-context` or MCP
`terminal_list` with `creationContext: true`. These are declarations at creation.
Continue to verify the actual target and current task before sending input.

Example in PowerShell for an authorized, idle local PowerShell session.
Set `$id` to a verified session UUID. Generate `$chat` once for this chat and
reuse it on later calls. Keep lease values in memory.

```powershell
$chat = [guid]::NewGuid().ToString()
$held = vt-bridge acquire $id --agent review --conversation-id $chat --ttl-ms 60000 | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not acquire input' }
$screen = vt-bridge read $id --conversation-id $chat --structured | ConvertFrom-Json
if ($LASTEXITCODE -or $held.control.generation -ne $screen.control.generation) { throw 'Read control again' }
$gen = $held.control.generation
$op = [guid]::NewGuid().ToString()
$held.lease | vt-bridge line $id --conversation-id $chat --lease-stdin --generation $gen --operation-id $op --expect $screen.revision --text "Write-Output ('VTB_'+'READY')" --until VTB_READY
vt-bridge operation-status $id --conversation-id $chat --operation-id $op
$held.lease | vt-bridge renew $id --conversation-id $chat --generation $gen --lease-stdin
$held.lease | vt-bridge release $id --conversation-id $chat --lease-stdin
```

Generate an operation UUID **before** each input. If the reply is lost, query
the same ID on the pinned instance and session. For a submitted input,
inspect the result. For an unknown outcome, check independent evidence.
Do not resend automatically. On an old instance or revoked lease, recheck
the actual target. The CLI preserves older `--lease` syntax for compatibility.
Piping with `--lease-stdin` keeps the lease out of command arguments.
One invocation only has one stdin source.

For a launch, save a different UUID before `new --operation-id UUID --conversation-id UUID`
or `terminal_create` with `operationId` and `conversationId`. After a lost
reply, check inventory. Only retry the identical creation within its
[deduplication window](INPUT.md#once-per-terminal-creation) on the original
instance. `operation-status` looks up input receipts only.

## Bounded reads

| CLI | MCP | Behavior |
| --- | --- | --- |
| `read ID --structured [--since REV]` | `terminal_snapshot` with `structured: true` | Grid, cursor and state. Replace the base when a full snapshot is returned. |
| `events ID [--since REV] [--generation N] [--timeout MS]` | `terminal_events` | Current structured snapshot on first call or if state changed. Otherwise wait for one event. Default 10 s, maximum 300 s. |
| `output ID [--after N] [--limit N]` | `terminal_output` | Page the 16 MiB ring of an opted-in session. Check `gap`, then use `next` as `after`. |
| `operation-status ID --operation-id UUID` | `terminal_operation_status` | Read your own submission state, including unknown results. |
| `secret-status --stdin` | `terminal_secret_status` | Check only the authorized reference state and expiry. |
| `logs ID [--after N] [--limit N]` | `terminal_logs` | Authorized audit metadata. Use page.next for the following after cursor. |
| `logs ID --recording [--jsonl]` | `terminal_replay` | Authorized recording page. In JSONL mode stdout contains only entries, stderr carries page metadata. Inspect gap and more. |

Use a persistent protocol subscription for continuous viewing. A bounded
agent observation uses one dedicated subscription. MCP removes the subscription
before reusing the connection, and drops the connection on cancellation or
ambiguous cleanup. A timeout leaves the session untouched. For missed state, a
control-only event or a missing base, read a new permitted snapshot. Never
infer a private screen from earlier updates. Use the operator's approved
private workflow. Only a local operator can register a value via
`secret --stdin`. Bind it with `--for`, `--env-name`, `--operation-id` and
`--ttl-ms` as appropriate. For a different recipient supply an environment
name or a creation operation UUID. Pass a JSON name-to-reference map to
`new --env-refs-stdin --operation-id UUID` or use MCP `envRefs`.
A trusted local operator can pipe a reference to `revoke-secret --stdin`.
Never put the underlying value into a line, tool argument, transcript or report.

## Smaller agent responses

Use `vt-bridge --compact read UUID --since REV` or start the adapter with
`vt-bridge mcp --compact`. The CLI switch precedes the command. Without it,
results retain the original format. In compact MCP mode pass `compact: false`
on a tool exposing that parameter to retrieve its original result. Keep `logs --jsonl`
for machine replay. The viewer, PTY, grants and on-disk audit format are unchanged.

- Reuse the last exact revision with `since`, `wait --after` or guarded
  input with `--expect` and one observation. For an idle terminal prefer
  `events` with the last control generation and a timeout over polling.
  [Live deltas](PROTOCOL.md#optional-live-deltas) are negotiated with the
  broker. Apply `scrollUp` before changes. Replace the base on a full response.
  Full wait and input observations can omit `incremental`.
- `lineBlocks` and `historyBlocks` may replace lines and history. Expand
  strings as single rows, `{repeat,text}` as exact repetitions and
  `{prefix,values,suffix}` as one row per value in order. Concatenate
  prefix, value and suffix exactly. Pad the viewport to `size.rows` with
  empty strings. Never pad history. Keep genuine trailing spaces.
- A structured `layout` maps zero-based row numbers to exceptions. Default
  rows contain one Unicode code point per column and trailing empty cells.
  `spans` start at `col` and cover `count` glyphs with the given width
  (default 1), colors and styles. `joined` pairs give column and code point
  count for a single glyph. `empty` pairs give column and width of internal
  blank cells represented by spaces. Honor `wrapped` and any row-specific
  `cols`. A changed row replaces the entire prior row, including its layout.
- Missing terminal modes mean false or mouse tracking `none`. Omitted
  optional owner fields and exit timestamps/results are null. Missing
  control flags are false. Inherit only name, program and creation time
  from a matching delta base. For an event, merge its `info` before its
  snapshot. For audit pages apply `common` to each entry before its fields.
- For rapid SOL-style logs use [paged output or continuous export](OUTPUT.md).
  Only explicit export writes a local capture file.

To reproduce the size comparison run `npm run test:compact -- --measure`
with Python and tiktoken available. Ordinary tests and runtime need neither.
Counts cover synthetic model-facing result text and serialized tool definitions.
Actual model billing depends on the host and tokenizer.

## MCP stdio

```json
{
  "command": "node",
  "args": ["/path/to/bridge/src/cli.js", "mcp"],
  "env": {
    "VTB_RUNTIME_DIR": "/path/to/private/runtime",
    "VTB_CREDENTIAL_FILE": "/path/to/private/assigned-file.json"
  }
}
```

Configure `--allow-write` and `--agent <label>` only for an approved writer.
The ten default tools and ten opt-in tools are listed in the
[tool table](README.md#mcp-tool-reference). In addition to reads, writers can create, open,
focus and detach views, acquire, renew, send, release, close and forget.
Opening a desktop view may require a supported terminal host. Discover
methods and grant limits before use. Use exact UUIDs for close, forget,
operation lookups and logs. Closing a running session additionally needs
the current lease, confirmation and user authorization. A separate host
console fallback has independent state and cannot override a denial.

### RPC latency measurements

From the `bridge` package directory, run the isolated synthetic benchmark with
an unchanged Protocol 3 checkout for the baseline comparison.

```sh
node scripts/bench-mcp.js --baseline-cli=/path/to/baseline/bridge/src/cli.js
```

The benchmark invokes the real MCP stdio adapters against a single temporary
broker, measuring process initialization and the first call, warmed list and
full/delta snapshots, the first and warmed batches of ten parallel reads, and
an acquire/read/input-with-observation/release workflow. Omit `--baseline-cli`
to measure only the current adapter. `--iterations`, `--cold` and `--batches`
select sequential, cold-start and parallel/workflow sample counts. The first
call still includes authentication and connection setup.
