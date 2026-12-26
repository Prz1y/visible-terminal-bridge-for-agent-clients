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

## Command receipts and guided replies

Use the local adapter with a matching Broker. Both options extend
`terminal_input`. Inspect a new handoff screen before sending anything.
Pass its exact session UUID, lease, generation, `expectRevision`, conversation
binding and a new operation UUID. The adapter never acquires control for you.
A passive preview cannot acknowledge a handoff.

### Capture a foreground command

For a nonsecret foreground line, add `capture`. The command still runs in the
visible terminal. A wrapper separates output before the PTY combines it.
Use ordinary input for full-screen, interactive, self-redirecting or background
programs. PowerShell accepts single cmdlets or native .exe/.com invocations
with scalar arguments in FullLanguage mode. The host execution policy must
permit the installed `capture-windows.ps1` helper. Use ordinary input to
change variables, aliases or other state in the caller's scope. Cmdlets produce rendered success
text and error records. Warnings, progress and host messages stay in the view.
CMD uses a child with delayed expansion off. Use UTF-8 text for native output.
Redirection can change buffering and color. The wrapper is visible
and may be retained in shell history. Keep secrets out of the command.

| Mode | When to use it |
| --- | --- |
| `bash` | A local Bash 5+ prompt with `tee`. The receipt uses the shell's active `pipefail` policy and includes per-stage codes for pipelines. |
| `ssh-bash` | A verified remote Bash 5+ prompt in a local PTY. Set `VTB_CAPTURE_SSH_HOST` on the adapter to a matching, authorized OpenSSH alias with batch SFTP access. Optionally set `VTB_SSH_CONFIG` to an absolute configuration path. |
| `powershell` | One local PowerShell cmdlet or native invocation. Check `succeeded` for cmdlets and the native exit code for external programs. |
| `cmd` | A single command in a child CMD with the current working directory and environment. Use ordinary input to change the parent shell. |

For example, in an existing Bash session with a checked empty prompt, inspect
the acquisition response first. Replace `$id` with its UUID and use the same
`$chat` at each step.

```powershell
$held = vt-bridge acquire $id --agent review --conversation-id $chat --include-snapshot | ConvertFrom-Json
$held.snapshot.lines
```

After checking the output, run a single capture and release the same lease.

```powershell
$op = [guid]::NewGuid().ToString()
$held.lease | vt-bridge --compact line $id --conversation-id $chat --lease-stdin --generation $held.control.generation --expect $held.snapshot.revision --operation-id $op --capture bash --text "printf 'ok'; printf 'note' >&2"
$held.lease | vt-bridge release $id --conversation-id $chat --lease-stdin
```

- `state: completed` confirms the command ended. Check `exitCode` or `succeeded`. Warnings can accompany exit code zero. `submitted` refers to input acceptance. `unknown` requires inspection. Never resubmit automatically.
- `stdout` and `stderr` each carry at most the last 2 KiB of text. Check the two `truncated` flags and `logsComplete` separately. `logs` identifies the private local operation directory under the runtime. Capture requires `history` permission. Private sessions are excluded. Persisted files remain until the operator removes them.
- The SSH option transfers log files by SFTP, with strict host verification, from a unique temporary directory on the same machine and account. It runs the test only in the original shell. An interrupted transfer may leave files to inspect at `cleanupPending`. The remote Broker relay is a separate transport.
- Use `observe.timeoutMs` or CLI `--timeout` for the observation deadline. Inspect both the submission status and local evidence on loss of a receipt. A close response carries `closeRequested: true` as the caller's intent. A PTY exit code describes that session's termination. `lost` means the PTY outcome is unconfirmed.

When `settled: true` and `cursorLine` are present, inspect the cursor row before
using the returned `revision` to guard the next input. Read again on an unexpected
prompt. Ordinary input observations and PTY output pages report `capture: "merged"`.

Bash capture requires `tee` and `mv`. The adapter places a fixed `capture.bash`
helper in the private operation directory, using SFTP for an SSH target.
One line in the existing Bash session sources the helper with the requested
command. Takeover or privacy suppresses pending previews and file references.
Previously launched processes can still write to their files. Use capture for
public, nonsecret foreground work only.

### Answer a fixed set of prompts

In `vtbtui`, a local operator selects the running session, opens Details with
**D** and toggles **G**. The default is off. For a known, nonsecret sequence
use a checked initial `line` and an ordered `replies` array, for example
`[{"prompt":"Continue?","answer":"yes"}]`. Use an exact prompt line without
trailing spaces. A mismatch, lost lease or disabled setting stops further
answers. Inspect `repliesSent`, `stopped` and the resulting screen. Choose
either replies or capture on a line. Both accept only a timeout in `observe`.

For a deliberate interrupt on a rapidly redrawing screen, send `keys:["ctrl-c"]`
to the verified session under the current lease and generation, omitting
`expectRevision` for that one action. The handoff and ownership checks still
apply.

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
