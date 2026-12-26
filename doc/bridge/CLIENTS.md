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
for the [shared agent policy](ACCESS.md#shared-agent-grants). An operator
can enable it with `--require-conversation`. Missing IDs on the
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
   attached read-only view is for observation. Read `createdBy` to identify the
   authenticated creator and `control` for the current controller. `attach` runs in
   the current interactive terminal. `open` / `terminal_attach` requests a desktop view.
3. Obtain a lease for the intended principal. Use `includeSnapshot` on acquisition
   or read again under the new lease, then pass the current generation and inspected
   revision with input. Renew before expiry while authorized. On human takeover
   stop writing. Wait for explicit grant before obtaining a new lease. Leave
   unfinished input intact.

For session identification when creating a PTY, `new --target LABEL --remote-task LABEL`
and MCP `terminal_create` with `creationContext: {target, remoteTask}` accept optional
public creation labels. Inspect them with `list --creation-context` or MCP
`terminal_list` with `creationContext: true`. These are declarations at creation.
Continue to verify the actual target and current task before sending input.

On Windows, `new --attach` or MCP `terminal_create` with `attach: true` also
opens a view. For a tab, specify `--tab-of VIEW_UUID` or
`attachOptions: {tabOf: VIEW_UUID}` respectively. An `attachError` can accompany
successful PTY creation. Check the returned session ID and view outcome before
trying `open` or creating anything else. The default attachment policy is off.
`VTB_AUTO_ATTACH=1`, or the MCP startup switch `--auto-attach`, enables a default
that the individual request can override using `--no-attach` or `attach: false`.
See [creation and attachment](VIEWER.md#create-and-open-together) for details.

To continue work later or hand control to a human, release the lease without
closing the PTY. Detach a view with `close-view VIEW_UUID` only when authorized.
To end an authorized session as an agent, pipe the current lease to
`close UUID --confirm --stdin` with the verified session UUID and its conversation
ID when bound.
`closeRequested: true` in the adapter reply records the caller's request. Inspect
`pending`, `status` and `exit` to determine the session lifecycle outcome.

Example in PowerShell for an authorized, idle local PowerShell session.
Set `$id` to a verified session UUID. Generate `$chat` once for this chat and
reuse it on later calls. Keep lease values in memory.

```powershell
$chat = [guid]::NewGuid().ToString()
$held = vt-bridge acquire $id --agent review --conversation-id $chat --ttl-ms 60000 --include-snapshot | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not acquire input' }
$held.snapshot.lines
```

Inspect the returned prompt. When it is ready, submit a fresh marker and
observe it through the same lease. Generate a new operation UUID for each write.

```powershell
$gen = $held.control.generation
$op = [guid]::NewGuid().ToString()
$tag = $op.Substring(0,8)
$marker = 'VTB_' + $tag
$op
$held.lease | vt-bridge line $id --conversation-id $chat --lease-stdin --generation $gen --operation-id $op --expect $held.snapshot.revision --text "Write-Output ('VTB_'+'$tag')" --until $marker --settle-quiet-ms 200
vt-bridge operation-status $id --conversation-id $chat --operation-id $op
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

Command capture and guided replies extend MCP `terminal_input`. Command capture
is also available as CLI `line --capture`. Both require a local adapter connected to a
local broker, even when a shell within its PTY is logged into another host. Use
an active, public session in the normal screen buffer and an approved input
lease. Inspect a new handoff screen, then pass its exact session UUID, lease,
generation, `expectRevision`, conversation binding and a fresh operation UUID.
Only `observe.timeoutMs` may accompany these options, from 200 to 300,000 ms.
Defaults are 15,000 ms for MCP assisted input and 10,000 ms for CLI capture.
The adapter checks the screen and ownership before sending anything. A passive
preview cannot acknowledge a handoff.

### Capture a foreground command

For a nonsecret foreground line add `capture`. The command still runs in the
visible terminal. A wrapper separates the output before it reaches the PTY.
This feature requires `history` permission and reserves a new private operation
directory. It works independently of the session's optional `captureOutput`
ring.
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
| `bash` | A local Bash 5+ prompt with `tee` and `mv`. The receipt uses the shell's active `pipefail` policy and includes per-stage codes for pipelines. |
| `ssh-bash` | A verified remote Bash 5+ prompt in a local PTY, with `tee` and `mv`. Set `VTB_CAPTURE_SSH_HOST` on the adapter to the same host and account via an authorized OpenSSH alias with batch SFTP access and host key verification. Optionally set `VTB_SSH_CONFIG` to an absolute configuration path. |
| `powershell` | One local PowerShell cmdlet or native invocation. Check `succeeded` for cmdlets and the native exit code for external programs. |
| `cmd` | A single command in a child CMD with the current working directory and environment. Use ordinary input to change the parent shell. |

For example, in an existing Bash session with a checked empty prompt, inspect
the acquisition response first. Replace `$id` with its UUID and use the same
`$chat` at each step.

```powershell
$held = vt-bridge acquire $id --agent review --conversation-id $chat --include-snapshot | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not acquire input' }
$held.snapshot.lines
```

After checking the output, run a single capture and release the same lease.

```powershell
$op = [guid]::NewGuid().ToString()
$op
$held.lease | vt-bridge --compact line $id --conversation-id $chat --lease-stdin --generation $held.control.generation --expect $held.snapshot.revision --operation-id $op --capture bash --timeout 30000 --text "printf 'ok'; printf 'note' >&2"
$held.lease | vt-bridge release $id --conversation-id $chat --lease-stdin
```

- `capture: "separate"` identifies the command capture receipt. `state: "completed"` confirms a command status was collected. Check `exitCode` or `succeeded`. Warnings can accompany exit code zero. A cmdlet may have `exitCode: null` with a boolean `succeeded`. `submitted: true` confirms input acceptance even when command `state` remains `"unknown"`.
- `stdout` and `stderr` each carry a preview of at most the last 2 KiB. Check the two `truncated` flags independently of `logsComplete`. When present, `logs` identifies the local private operation directory where the `stdout`, `stderr` and `status.json` files are written. Missing files and failed transfers can set `logError` with `logsComplete: false`. Persisted files remain until the operator removes them.
- The SSH option transfers log files by SFTP, with strict host verification, from a unique temporary directory on the same machine and account. It runs the test only in the original shell. An interrupted transfer may leave files to inspect at `cleanupPending`. The remote broker relay is a separate transport. `VTB_SSH_HOST` selects that relay and does not enable this local assisted workflow.
- On timeout, a missing receipt or `state: "unknown"`, query the original `operationId` and inspect the actual work and local files before further input. The foreground command can continue after the observation deadline. `operation-status` reports PTY submission only. A repeated capture uses a reserved operation directory and can return `OPERATION_CONFLICT`. Keep the original evidence.

When `settled: true` and `cursorLine` are present, inspect the cursor row before
using the returned `revision` to guard the next input. Read again if the prompt is
unexpected, the return lacks a settled screen or ownership has changed. Ordinary
input observations and PTY output pages report `capture: "merged"`.

The adapter places a fixed `capture.bash`
helper in the private operation directory, using SFTP for an SSH target.
One line in the existing Bash session sources the helper with the requested
command. Takeover or privacy suppresses pending previews and file references.
Previously launched processes can still write to their files. Use capture for
public, nonsecret foreground work only.

### Answer a fixed set of prompts

In `vtbtui`, a local operator selects the running session, opens Details with
**D** and toggles **G**. The default is off. For a known, nonsecret sequence call MCP
`terminal_input` with a checked initial `line` and an ordered `replies` array, for example `[{"prompt":"Continue?","answer":"yes"}]`.
Choose either replies or capture on a line. The adapter accepts up to 16 planned
pairs of prompt and answer, each at most 256 characters. It checks the exact
logical cursor line with trailing spaces removed, a newly observed revision and
the continued validity of the lease and operator's setting. A mismatch, sensitive
prompt, lost lease, private transition or disabled setting stops further answers.
`repliesSent` counts the replies whose input was submitted. Inspect `stopped` if
present, and the returned screen. For an uncertain step the receipt can contain
`state: "unknown"` and `pendingOperationId`. Query that ID before proceeding.

For a deliberate interrupt on a rapidly redrawing screen, send `keys:["ctrl-c"]`
to the verified session under the current lease and generation, omitting
`expectRevision` for that one action. The handoff and ownership checks still
apply.

## Bounded reads

| CLI | MCP | Behavior |
| --- | --- | --- |
| `read ID --structured [--since REV]` | `terminal_snapshot` with `structured: true` | Grid, cursor and state. Replace the base when a full snapshot is returned. |
| `events ID [--since REV] [--generation N] [--timeout MS]` | `terminal_events` (`since`, `generation`, `timeoutMs`) | `current` snapshot if no usable unchanged base exists, the generation changed or the session is no longer running. Otherwise waits for one `event` or `timeout`. Default 10 s, maximum 300 s. |
| `output UUID [--after N] [--limit N]` | `terminal_output` (`after`, `limit`) | Page the 16 MiB ring of an opted-in session. Check `gap`, then use `next` as `after`. `limit: 0` (CLI `--limit 0`) reports bounds without output. |
| `operation-status ID --operation-id UUID` | `terminal_operation_status` | Read your own submission state, including unknown results. |
| `secret-status --stdin` | `terminal_secret_status` | Check only the authorized reference state and expiry. |
| `logs ID [--after N] [--limit N]` | `terminal_logs` | Authorized audit metadata. Use page.next for the following after cursor. |
| `logs ID --recording [--jsonl]` | `terminal_replay` | Authorized recording page. In JSONL mode stdout contains only entries, stderr carries page metadata. Inspect gap and more. |

Use a persistent protocol subscription for continuous viewing. A bounded
agent observation uses one dedicated subscription. MCP removes the subscription
before reusing the connection, and drops the connection on cancellation or
ambiguous cleanup. A timeout leaves the session untouched. Preserve the latest generation from
a control-only event even when the screen revision has not changed. For missed state
or a missing base, read a fresh permitted snapshot. Never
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
- For rapid SOL-style logs use the [PTY capture ring or continuous export](OUTPUT.md).
  `output UUID --save NEW_FILE --follow` drains the merged stream to a new local
  file. The console program handles serial communication over its own link. For a supported
  noninteractive shell command, command capture separately writes both streams
  to its private operation directory.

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

For an approved writer, add `--allow-write` and optionally `--agent <label>`.
The MCP startup switch `--default-cwd DIR` or environment `VTB_DEFAULT_CWD`
sets a default creation directory in write mode. Use an existing absolute path
for a local broker. With a remote broker relay, set the target path explicitly in
`--default-cwd` or the creation tool's `cwd`. `terminal_create.cwd` always takes
precedence. For local CLI creation, the default directory is the invoking
process's working directory.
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
