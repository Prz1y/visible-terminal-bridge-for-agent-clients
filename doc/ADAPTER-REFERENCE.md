# VTB adapter reference

**English** · [简体中文](ADAPTER-REFERENCE.zh-CN.md) · [Integration guide](AGENT-INTEGRATION.md) · [How it works](HOW-IT-WORKS.md) · [All guides](INDEX.md)

Use this when adding VTB to an agent framework, desktop app or tool runner. This guide covers **protocol 3**. Check `capabilities.features` on the connected broker before relying on optional behavior. Start with a disposable shell and the [client grant](AGENT-INTEGRATION.md#prepare-one-test-session). The public [protocol](bridge/PROTOCOL.md) and [schema source](../bridge/src/protocol.js) define the exact fields.

## Pick the boundary

- **CLI.** Spawn the executable with an argument array. Read stdout as JSON, check the process exit code and handle stderr separately. Use stdin for a lease. `attach` requires an interactive TTY. `logs --jsonl` and `relay` use streaming formats.
- **MCP.** Launch `node /absolute/path/to/cli.js mcp --compact` with the assigned environment. Use an MCP SDK for initialization, `tools/list` and `tools/call`. VTB tool handlers serialize the payload in a text content item. Check `isError` and the content type before parsing. Also handle SDK validation and transport errors independently.
- **Relay.** Launch `node /absolute/path/to/cli.js relay` under an explicitly delegated identity. Exchange VTB JSON lines. A custom client can use this public entry point without importing internal modules.
- **Local IPC.** Connect directly to the private endpoint if you need native transport control. You are responsible for verifying runtime and credential ownership, negotiating version 3, handling events and reconnecting. [Direct client example](bridge/PROTOCOL.md#minimal-local-example)

## Operation map

| CLI | MCP | Protocol 3 | Notes |
| --- | --- | --- | --- |
| `info` / `list` | `terminal_info` / `terminal_list` | `info` / `list` | Check the instance and granted scope. |
| `new` | `terminal_create` | `create` | A new PTY. The creator gains access to that session. |
| `open` | `terminal_attach` | `open` | Open or reuse a desktop view. Inspect state. |
| `focus` / `close-view` | `terminal_focus` / `terminal_close_view` | `focus` / `close-view` | Target a viewId. |
| `read` / `wait` | `terminal_snapshot` / `terminal_wait` | `snapshot` / `wait` | Select full, structured, incremental or literal wait. |
| `events` | `terminal_events` | `subscribe` / `unsubscribe` | Bounded adapter wait or a persistent protocol subscription. |
| `acquire` / `renew` / `release` | `terminal_acquire` / `terminal_renew` / `terminal_release` | `acquire` / `renew` / `release` | A lease belongs to one principal. |
| `line` / `text` / `key` | `terminal_input` | `input` | Send exactly one of line, text or keys. |
| `operation-status` | `terminal_operation_status` | `operation-status` | Query an input UUID as the submitting principal. |
| `output` | `terminal_output` | `output` | Read captured bytes. Saving to a file is a CLI action. |
| `secret-status` | `terminal_secret_status` | `secret-status` | Query reference status only. |
| `logs` | `terminal_logs` | `logs` | Authorized audit metadata. |
| `logs --recording` | `terminal_replay` | `logs` | Set recording to true for screen history. |
| `close` / `forget` | `terminal_close` / `terminal_forget` | `close` / `forget` | Terminate versus discard an ended record. |
| — | `terminal_open` | `create` → `open` → `acquire` → `snapshot` | Write-mode MCP composite helper. Adapts to broker capabilities (`create.autoAttach`, `create.holdOnExit`, `list.context`, `acquire.includeSnapshot`). Never kills the PTY if attach or acquire fails. |
| — | `terminal_run` | `acquire` → `snapshot` → `input` → `release` | Write-mode MCP composite helper. Refuses non-running sessions, alternate-buffer TUIs (`ALTERNATE_BUFFER`) and password prompts (`PASSWORD_PROMPT`) before typing; rejects unsupported `afterEcho`/`settleQuietMs` with `UNSUPPORTED_CAPABILITY`; retains the lease without replay on `STATE_UNKNOWN`, takeover or timeout; never closes sessions. |

**The naming trap.** MCP `terminal_attach` maps to `open`. A native foreground viewer calls `attach` on a persistent connection, renders the initial frame, acknowledges `view-ready` when required, then handles `frame`, `control`, `exit`, `lost` and `detach` events. Human-only operations are `human-input`, `human-takeover`, `human-grant`, `human-private` and `resize`. Never route agent input through them.

Operator startup, grant management, secret registration and broker shutdown are outside the MCP tool set. For operator commands see [access control](bridge/ACCESS.md) and [broker lifecycle](bridge/BROKER.md).

## Permission map

Set a role and exact session scope first. `--allow` is repeatable. Once supplied, list **every** required permission. For an existing window you may also need `--view VIEW_UUID`. Scope defaults to empty. New sessions are added to the creator's scope.

| Task | Required permissions and conditions |
| --- | --- |
| Observe one session | `read` under an observer grant plus `--session UUID` |
| Send input to an existing shell | Agent role with `read`, `lease`, `input`. MCP also needs `--allow-write`. |
| Read scrollback or captured output | `read` and `history`. Captured bytes exist only for sessions created with capture enabled. |
| Create a shell | `create`. Add `history` for capture or `secret-use` for a delegated one-use environment reference. Keep these two launch modes separate. |
| Manage desktop views | `read` and `open`, plus `focus` or `close-view` as needed. Closing someone else's view additionally needs `close-others`. |
| Read audit and recordings | `read` and `audit`. Add `history` and `recording` for content. The selected stream must have been enabled. |
| End a running session | `close`, exact UUID, current lease, explicit operator authorization and confirmation. For a delegated CLI, pipe the lease to `close UUID --confirm --stdin`. |
| Forget an ended session | `forget` on the exact UUID after preserving the evidence |

A grant authorizes a set of operations. The lease decides which agent can type now. A display name, `--agent` flag or tool name cannot replace either check. The [role table](bridge/ACCESS.md#grant-rules) covers human viewers and local administration.

## One guarded write

Use the `agent` version of the [local CLI setup](AGENT-INTEGRATION.md#b-local-commands) in the same operator PowerShell. Reuse `$chat` from that setup. This example is only for the disposable PowerShell demo. Confirm the prompt is idle and the session UUID and PID match before running it.

```powershell
$hold = node @vtb acquire $id --conversation-id $chat --agent $client --ttl-ms 60000 | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the owner before continuing' }
try {
  $screen = node @vtb read $id --conversation-id $chat | ConvertFrom-Json
  if ($LASTEXITCODE -or $screen.control.generation -ne $hold.control.generation) {
    throw 'Control changed'
  }
  $op = [guid]::NewGuid().ToString()
  $prefix = 'READY_' + $op.Substring(0,8) + '_'
  $marker = $prefix + $target.pid
  $line = "Write-Output ('$prefix' + `$PID)"
  $op
  $hold.lease | node @vtb line $id --conversation-id $chat --lease-stdin --generation $hold.control.generation --expect $screen.revision --operation-id $op --text $line --until $marker
  if ($LASTEXITCODE) { throw 'Inspect operation status and the current screen' }
  node @vtb operation-status $id --conversation-id $chat --operation-id $op
} finally {
  $hold.lease | node @vtb release $id --conversation-id $chat --lease-stdin
}
```

The example prints the operation UUID before sending. Look for `reason: matched`, a marker ending in the original PID and `state: submitted`. The marker is assembled by the target shell so a simple echo of the command cannot satisfy the wait. For another program choose evidence appropriate to that program.

For a host function, keep the high-level decision in the model and these checks in host code. Bind the target, authorized command and timeout there. Require any host approvals before calling VTB.

```text
select the chat UUID and use it for every applicable call
discover -> verify endpoint, instance, principal, scope and session
snapshot -> inspect host, prompt, control and outstanding work
acquire -> keep lease and generation in trusted memory
try
    snapshot again -> verify generation and approved context
    allocate operationId and save it before sending
    submit one input with generation and expectRevision
    inspect the receipt and the observed output
    on missing reply -> query operation-status for the same operationId
finally
    release only the lease still held by this client on the same instance
```

A lease lasts five minutes by default. The allowed range is 1,000 to 3,600,000 ms. Another acquisition during a lease fails with `AGENT_CONTROL`. Use a [per-chat UUID](bridge/INPUT.md#sharing-a-client-across-conversations) for shared clients. Renew with the lease and current generation. Use a finite deadline and allow time for the transport beyond an observation timeout.

With matching VTB 0.5.0-dev.0 components, issue a [shared agent grant](bridge/ACCESS.md#shared-agent-grants) with `--require-conversation` to reject missing chat IDs with `CONVERSATION_REQUIRED`. This option is off by default. Check `access.requireConversation` and pass the same UUID on creation and subsequent calls. A shared credential still depends on the client supplying the correct UUID. Use separate grants for independent access and revocation.

## IDs and safe recovery

| Field | Lifetime and purpose |
| --- | --- |
| `runtimeId` | Runtime location. It can stay the same across restarts. |
| `brokerInstanceId` | One broker start. Pin on every request, including hello. |
| `principalId` | Credential identity. A new grant has its own identity. |
| `session.id` / `session` / `sessionId` | Same UUID in records, method arguments and events respectively. Avoid name-only writes. |
| `viewId` | One window, tab or manual attachment. `open.requestId` coalesces matching opens. |
| `conversationId` | One UUID per chat across reconnects. Include it on creation, lease actions, snapshot, wait, input, receipt lookup and agent close. |
| `control.generation` | Control transition. Use with the current lease. |
| `revision` / `baseRevision` | Screen version and the exact base for applying a patch. |
| `id` / `operationId` | One transport request versus one logical input or creation. A new request ID does not guarantee unique execution. |
| `sequence` / `subscriptionId` | Event order across a connection versus one subscription on that connection. |

For a lost **input** reply, query `operation-status` under the original instance, principal, conversation, session and operation UUID. `queued` and `sent` can still be in progress. `submitted` means the backend accepted bytes. `cancelled` and `rejected` mean they were not submitted. `unknown` requires independent evidence. Never automatically repeat a command. Up to 4,096 explicit operations per session are retained for five minutes after settlement.

For **creation**, check [negotiated capabilities](bridge/PROTOCOL.md#protocol-3-feature-discovery). Save a fresh `operationId` before launching. With `create.once`, the same principal on the same broker can retrieve the same session using the identical request. Changed parameters, including a changed conversation ID, cause `OPERATION_CONFLICT`. For five minutes after removal or eviction, a repeat cannot launch another PTY. Check inventory and actual work after an instance change, record expiry or uncertain outcome. See [retention and limits](bridge/INPUT.md#once-per-terminal-creation).

## Protocol client example

After [local setup](AGENT-INTEGRATION.md#b-local-commands), run the existing standard-library client from the repository root. It starts a local relay with your delegated environment. An agent grant can be narrowed to observation.

```powershell
$env:VTB_CLI_PATH = $info.cliPath
node "--env-file=$envFile" .\bridge\examples\client.mjs list
node "--env-file=$envFile" .\bridge\examples\client.mjs screen $id
```

[client.mjs](../bridge/examples/client.mjs) also demonstrates `watch`, `key`, `audit` and `recording`. The `key` example omits `conversationId` and needs a separate test grant without `--require-conversation`. The sample watch stops after one update or a boundary. Use a continuous reader in a long-lived app.

These are three separate requests to **relay**, with placeholders. Replace the instance UUID first. Wait for each response and verify it before sending the next request. Select the session from the list. Preserve the actual host permission profile where applicable.

```jsonl
{"id":1,"method":"hello","params":{"minProtocol":3,"maxProtocol":3,"role":"observer","requireCapabilities":["list","snapshot"]},"brokerInstanceId":"<verified-instance-uuid>"}
{"id":2,"method":"list","params":{"status":"active"},"brokerInstanceId":"<verified-instance-uuid>"}
{"id":3,"method":"snapshot","params":{"session":"<selected-session-uuid>","structured":true},"brokerInstanceId":"<verified-instance-uuid>"}
```

A relay hello **omits** `token` and `principalId`. The relay authenticates locally with its assigned file. A **direct** pipe or socket hello requires those fields from the protected credential. Never log either handshake's sensitive data. The [SSH transport](bridge/REMOTE.md) uses a target-side delegated identity. VTB does not provide an HTTP gateway.

- Use one UTF-8 JSON object per LF-terminated line. Direct broker connections have 3 seconds for hello. The stdio relay allows 12 seconds for its outer handshake. The frame limit is 8 MiB including LF. Keep at most 64 requests in flight with distinct positive integer IDs.
- Route replies by ID, even when they arrive out of order. Events can arrive between replies. Check the instance, session and event sequence before filtering by subscription.
- Export the schema with `node bridge/src/schema.js` from the repository root. Validate `request.<method>`, `success.<method>`, `error` and `event` under `$defs`. Check live capabilities before optional fields. Unknown fields are rejected.

## Screen synchronization

1. Start with a full snapshot. Keep separate state per instance and session. A protocol subscription belongs to one connection. Up to eight distinct sessions can be subscribed on one connection.
2. Accept a delta only if the base revision and identity match. Shift rows up by `scrollUp` first, then replace each affected text row and its cells. Refresh cursor, modes, status and control even when no rows changed.
3. A bounded `terminal_events` call can return `current`, `event` or `timeout`. A control-only event need not carry a screen. A persistent client should consume every event and unsubscribe on the same connection.
4. On a sequence gap, resize, buffer switch, lost base or reconnect, accept a new full frame or explicitly request one without `since`. A privacy event invalidates cached content immediately. Wait for disclosure before reading again.
5. For compact responses, expand `lineBlocks`, `historyBlocks` and layout exceptions as documented in [client formats](bridge/CLIENTS.md#smaller-agent-responses). A client needing original structured cells can request `compact: false` on supported compact MCP tools.

A screen revision is not an output byte offset. For opt-in capture, check `gap` and advance `after` to the returned `next`. An audit page has its own pagination cursor. Never interchange these values.

## Diagnose by symptom

| Symptom | First useful check |
| --- | --- |
| No tools or invalid JSON | Verify executable, argument boundaries, stdio transport and clean stdout. `mcp` and `relay` speak different protocols. |
| Only 10 tools | Read-only MCP mode. A writer also needs explicit host approval, an agent grant and `--allow-write` (22 tools including `terminal_open` and `terminal_run`). |
| Empty list / `FORBIDDEN` | Check the credential selector, principal, session scope and visible views. |
| `AUTHENTICATION_FAILED` / `STALE_INSTANCE` | Stop writing. Verify the endpoint and pin. Reissue credentials only through the operator. |
| `CONVERSATION_REQUIRED` | Supply the UUID owned by this chat, including on a pre-acquisition snapshot. |
| `HUMAN_CONTROL` / `AGENT_CONTROL` / `LEASE_REVOKED` | Observe the current owner. Wait for handoff, then reacquire. |
| `SCREEN_REQUIRED` / `SCREEN_CHANGED` | Take a fresh authorized snapshot and reassess the intended input. |
| `PRIVATE_SESSION` / `PRIVATE_RESIDUE` | Drop cached content and wait for a confirmed end to private mode. |
| `OUTPUT_DISABLED` / `OUTPUT_GAP` | Check capture at creation and the earliest retained offset. Report missing output. |
| `TAKEOVER_REQUIRED` / `INVALID_TAKEOVER` | Use Ctrl+] then t during an agent lease. The setting accepts only `0` or `1`. |
| `RESTRICTED_PROFILE` | Respect the host restriction. Never change the profile from inside an adapter. |

## Before claiming support

- [ ] Verify the actual host starts the selected adapter on the expected machine. Record host version, OS, Node, VTB version, transport and tool count.
- [ ] Check two separate grants, an out-of-scope denial and read-only access without changing the writer.
- [ ] Prove a single PTY PID and environment survive a handoff, a viewer detach and an adapter reconnect.
- [ ] Exercise default and explicit takeover, stale lease rejection, a lost receipt, a full resync and a private interval with synthetic data.
- [ ] Close only the disposable session. Check that another session survives. Document unsupported features and untested platforms.

From the source `bridge/` directory use `npm run` with each script name, including `test:protocol`, `test:access`, `test:lease`, `test:screen`, `test:adapters`, `test:compact` and `test:reference`. Run `npm run test:windows` on a free interactive desktop. It opens actual windows and tabs. These tests complement an actual host-side check.
