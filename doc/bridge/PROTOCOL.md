# VTB protocol 3

**English** · [简体中文](PROTOCOL.zh-CN.md) · [Bridge guide](README.md)

VTB 0.5.0 supports **Protocol 3 only**. The broker, viewers, CLI, MCP server and SSH relay must agree on version 3. Protocol 2 is retired. An incompatible handshake returns `UNSUPPORTED_VERSION`. [Upgrade existing installations](RELEASE.md#upgrading-to-050).

The 36 RPCs include `hello`. Each `list` entry includes `createdBy` with the authenticated `principalId`, `displayName` and `role` at creation. This historical identity stays the same across handoffs and is independent of `details`. Use the record's `control` for the current owner. Recovered sessions without a known creator return `null`.

The `src/protocol.js` file
defines the methods, results, errors and events. Run `node src/schema.js`
from the source `bridge/` directory or the installed package root. The
source checkout also supports `npm run --silent schema`. The package includes
`protocol.schema.json` (draft 2020-12). Use `$defs["request.<method>"]`,
`$defs["success.<method>"]`, `$defs.error` and `$defs.event`.
The success definition follows the method recorded
against the response ID. Runtime checks additionally enforce state, authorization,
platform, byte limits and relationships between fields.

## Wire rules

Messages are JSON objects. The local transport is one UTF-8 object per LF-terminated
line (no BOM, embedded newlines escaped, optional CR before LF). The maximum is
8 MiB including LF in either direction. Invalid UTF-8, malformed JSON, oversized
frames, more than 8 MiB of queued output, missing/invalid IDs, duplicate in-flight IDs
or more than 64 concurrent requests close just that connection. An incomplete final
line is discarded. Other transports must preserve object boundaries and order.

- Send `{id, method, params}` with a positive safe integer ID and an object even
  for empty parameters. Replies are exactly `{id, result}` or `{id, error:{code,message}}`.
  Responses may arrive out of order and interleave with events. Use fresh IDs even
  after a local timeout. No automatic retry, cancellation or replay is implied.
- Complete `hello` within three seconds. Supply inclusive integer `minProtocol` and
  `maxProtocol`, credentials and optional `requireCapabilities` (method or feature names).
  The only supported version is 3. Success returns the selected version, runtime
  identity and capabilities. Check `info.capabilities` for platform-specific
  features. Support alone grants no permission. One successful hello per connection.
- A missing range or one that excludes 3 fails with `UNSUPPORTED_VERSION`.
  Local clients also check the registration before connecting.
  Unknown methods and fields are rejected. Negotiate new optional methods first.
  Incompatible envelope, field or semantic changes require a new protocol version.
- `runtimeId` identifies a location. A fresh UUID `brokerInstanceId` identifies
  each broker start. The broker publishes both IDs and its PID in `broker.json`,
  `hello`, `ping` and `info` (PID under `health` for info). Include the optional
  top-level `brokerInstanceId` on **every** request including hello. The broker
  checks it before dispatch and returns `STALE_INSTANCE` on mismatch. Omitted
  guards target the connected broker. Always compare discovery with hello.
  First-party clients pin the connection to discovery and check incoming events.
- A session UUID appears as `id` in session records, `session` in method parameters
  and receipts, and `sessionId` on views and events. A view UUID is `viewId`.
  Display names only aid discovery. Adapters resolve supported name arguments
  through list before sending the exact ID. Forget and MCP close always require IDs.
- `open.requestId` is a business operation key scoped to the session, surface
  kind, read-only mode, effective takeover policy and target window. It coalesces opening/attached views and defaults to
  `default`. For each logical creation or input, generate a fresh UUID
  `operationId`. See [input and creation](INPUT.md) for deduplication and receipt retention.
  Transport request IDs do not deduplicate input.
- Viewer events use `{event, runtimeId, brokerInstanceId, sessionId, viewId, sequence, ...}`.
  Sequence starts at 1 and increases per connection in send order. Correlate by
  view and session, including events during attach. `frame`, `control` and `exit`
  carry respectively `frame`, `control` and `info`. `detach` may carry a diagnostic `reason`.
  Screen revision tracks parsed output and resize, control generation tracks
  handoffs. Neither counts events. Reconnect with a fresh snapshot.
- A caller with `read` permission can opt into `hello.params.lifecycleEvents: true` on that connection.
  Each `lifecycle` event uses the same envelope and sequence, plus ISO timestamp
  `at` and `transition`. Session events (`created`, `closing`, `close-failed`,
  `exited`, `lost`, `forgotten`) carry a null view ID. View events (`attached`,
  `detached`, `view-failed`) require visibility of both session and view. No
  screen, input, credential or lease is included. Delivery is live only.
  A broker crash can prevent any final event. Check health and instance on
  reconnect. Use `list` to reconstruct current membership.

## Methods and authorization

Direct IPC requires a broker-issued `principalId` and matching private `token`
in hello. The [relay](REMOTE.md#relay-contract-and-failures) uses its assigned
local grant. Omit both credential fields from the outer relay hello. Neither a display name, a claimed role nor a permission profile establishes
identity. The selected role defaults to the issued role. A delegated caller may
request its own role or narrow to observer. The operator may select any role.
Permissions are intersected with that role's ceiling. `hello.access` and online
`info.access` contain the effective principal ID, display name, role, permissions
and session/view scopes. Scope is a UUID array or `"*"`. Session creation adds
that exact ID to the creator's scope. An owned view is also visible within the
session scope. A view grant never widens the session scope.

| Methods | Required authority and behavior |
| --- | --- |
| ping, info, list | Authenticated. Ping and info include [health and retention limits](BROKER.md). Counts, sessions and views are filtered. List includes view owner IDs. |
| grant, rotate, revoke | Operator `manage`. Issue or replace a private credential file, or remove authorization. Return public metadata only. |
| snapshot, wait | `read` on the session. Snapshot returns text or a [structured grid](SCREEN.md), with an optional cached delta. Nonzero snapshot history also needs `history` and forces a full screen. Wait uses literal text and defaults to 10 s, up to 300 s. |
| output | `history` on the exact session. Opt-in PTY output by UTF-8 byte cursor. See [capture and gaps](OUTPUT.md). |
| subscribe, unsubscribe | `read` on the session. Return an initial structured snapshot, then ordered [screen and control events](SCREEN.md) until cancellation, disconnect or forget. |
| logs | `read` and `audit` on the session, plus `history` and `recording` for a content timeline. [Journal status, pagination, gaps and offline export](AUDIT.md). |
| create | `create`. Each env reference additionally requires `secret-use` and matching recipient, variable and any bound creation UUID. Optional `captureOutput: true` needs `history` and excludes env references. `attach: true` also needs `open` and visibility of any target tab host before startup. |
| secret, revoke-secret | Operator `secret`. Register through a trusted input channel, or invalidate a pending reference. |
| secret-status | `read`, `secret-use` or `secret`. Status only, restricted to the recipient and local control role. |
| acquire, renew, release | `lease` on the session. Delegated labels come from the grant. Renew requires the current lease and generation. Optional `ttlMs` applies on acquisition or renewal. Optional `acquire.includeSnapshot: true` also needs `read` (plus `history` when `history > 0`), drains pending parser output and returns the lease and fresh text snapshot together. For a grant with `input`, this satisfies the handoff read requirement if no preceding write was in flight. |
| input | `input` and current principal's lease. One of `text`, `line` or `keys`. Optional generation, operation UUID, revision guard and one [observation mode](INPUT.md#waiting-for-text). Quiet must be shorter than timeout. Text observation accepts optional `settleQuietMs` (100–2000 ms). |
| operation-status | `read` on the session. Query one input UUID for the authenticated principal and conversation. |
| open | `open` on the session permits a desktop window or tab on supported hosts. An authorized opener can request `readOnly: true`. The default is interactive. A tab also needs visibility of the host view and its session. Every view descriptor reports its `readOnly` flag. Retained views report true. See [native viewers](VIEWER.md). |
| focus, close-view | `focus` or `close-view` on a visible view. Closing another principal's view also needs `close-others`. Agents cannot detach a connected view holding human control, even one they opened. Closing a view preserves the PTY. |
| attach, view-ready, detach | `attach` on the session. Create a manual viewer, acknowledge rendering, release the connection's view. Omit viewerPid for an immediately ready manual view. Only the local operator can bind a pending desktop launch. A view restricted to read-only interaction may report `readOnly: true` in the attach receipt. |
| human-input, human-takeover, human-grant | `human-input` on the bound view. Actual input takes control by default. With automatic takeover disabled, an active agent lease requires an explicit human takeover first. |
| human-private | `private-input` on the bound human view. Enter or explicitly confirm the end of [private input](SECRETS.md). |
| resize | `resize` on a bound interactive view. Only resize-authorized interactive viewers participate in primary election. |
| close | `close` on the session. Agent close of a running PTY requires `confirm: true` and the matching current lease. The result reports `status`, `exit` and `pending` for PTY closure. The local operator may explicitly close. |
| forget, stop | `forget` on an exited or lost session. `stop` is operator-only and requires an idle broker. |

See [local authorization](ACCESS.md) for grant ceilings, credential lifecycle and OS boundaries.
The journal is separate from private diagnostic logs. Inspect `health.audit`
for enabled streams, pending writes, eviction, loss and storage errors.

### Interactive view policy

For an interactive `open` or manual `attach`, omit `autoTakeover` for the
configured default or send `autoTakeover: false` to require explicit human
takeover while an agent has the lease. The restriction is confirmed by
`autoTakeover: false` in the open or attach result. A launched viewer
inherits its pending view's policy. Do not send `true` as a wire value.
The [viewer guide](VIEWER.md#automatic-takeover) covers the environment option.

### Create attachment and exit policy

`create.attach: true` requests one visible view after the PTY starts.
Its optional `attachOptions` accepts the existing open options
`tabOf`, `requestId`, `readOnly` and `autoTakeover: false`. The broker
checks open permission and host scope before creating anything.
After successful PTY creation it returns the session record, plus either
`view` (state `attached`) or `attachError: {code,message}`. A failed
view launch does not undo creation. Without attachment, those fields are
absent. A creation `operationId` deduplicates both operations, and retains
the original attachment receipt even if a subsequent view closes.

`create.holdOnExit` optionally sets `never` (default), `onError` or
`always`. `onError` retains abnormal exits and lost PTYs. `always` also retains
normal exits. Explicit session closure and exit during an active private-input interval are
excluded from the hold policy. For the applicable policy, `open` can attach to the retained final
screen. The broker enforces read-only interaction and existing disclosure limits
regardless of the viewer's login role.
See [retained views](VIEWER.md#hold-on-exit) for retention and private sessions.

The open handshake, including any final screen drain, has a 20 s budget.
First-party clients allow 24 s for open and 36 s for create with attachment,
with a further 4 s for relay transport. Client timeouts do not prove PTY
failure. Inspect the inventory and use the same creation UUID for a retry.

## Protocol 3 feature discovery

`hello.capabilities` includes RPC names (excluding `hello`) and dotted feature
names. Raw `info.capabilities.methods` lists those RPCs. Online CLI `info` and
MCP `terminal_info` also copy the dotted names from `hello` into
`capabilities.features`. The raw `info` schema omits `features`. Use
`requireCapabilities` for mandatory behavior. The SSH relay checks the capabilities
of the connected broker as well as its own. For platform support also inspect
`info.capabilities.views`, `focus`, `ptyBackend` and `observe`.

| Feature | Contract |
| --- | --- |
| `input.handoff` | [Read before writing](INPUT.md#who-can-write) after a previous holder, including agent release, expiry and revocation. |
| `close-view.human` | The broker refuses agent detachment of the human writer's view. |
| `wait.fresh` | [Fresh text matching](INPUT.md#waiting-for-text) on observed input and waits with a baseline. |
| `create.once` | [Creation deduplication](INPUT.md#once-per-terminal-creation) for a supplied operation UUID. |
| `create.autoAttach` | The create options and partial-success attachment receipt above. |
| `create.holdOnExit` | The opt-in natural-exit policy above. |
| `create.conversationId` | `create` accepts a chat UUID and compares it when checking an operation retry. |
| `create.creationContext` | `create` accepts optional `creationContext: {target?, remoteTask?}` labels supplied explicitly at launch. They are included in the creation fingerprint. |
| `grant.requireConversation` | The operator may issue [shared agent grants](ACCESS.md#shared-agent-grants) with `requireConversation: true`. These grants carry this field in `access` and require matching clients. |
| `list.details` | `list({details:true})` adds `captureOutput` and `recoveryMs`. A zero grace period means the PTY has no pending owner-loss protection. |
| `list.creationContext` | `list({creationContext:true})` includes the optional `creationContext` for public sessions in read scope. Existing list and session responses keep their previous fields. |
| `logs.details` | `logs({details:true})` includes session-scoped conversation tags where available. |
| `acquire.conversationId`, `grant.managed` | Explicit advertisement of conversation binding and managed grants introduced in 0.3.0. |
| `acquire.includeSnapshot` | `acquire({includeSnapshot:true, history?})` returns a fresh `snapshot` atomically (requiring `read` and, for nonzero `history`, `history`) and marks the writable lease as having observed the screen if no previous write was in flight. |
| `input.settleQuietMs` | Text observation on `input` accepts `settleQuietMs` (100–2000 ms) to wait for brief post-match quiet after pending output has been parsed, then return the latest snapshot with `reason: "matched"`. `settled: true` means the quiet period elapsed. A deadline or PTY exit after a match yields `settled: false`. |

Creation context carries historical declarations supplied by the creator.
Each label is a public string of up to 128 UTF-16 code units with at least one
non-whitespace character. Control, format and Unicode line/paragraph separator
characters are forbidden. Labels are independent of program arguments.
Verify machine identity and remote work from actual terminal evidence.
The labels are omitted for private sessions and from screen and audit responses.
The standard session fields `sshConnection` and `remoteTask` remain `"unknown"`.

CLI and MCP request optional details when the broker advertises them.
The adapters refuse unsupported acquisition, input, guarded waits, creation
with an operation ID, attachment or exit policy, and agent view closure. Never resubmit writes to probe
another version.

### Adapter extensions

CLI and MCP use the above RPCs and extend their public presentation and workflow.
The wire schema applies to direct IPC and stdio relay messages.

- `line --capture` and MCP `terminal_input.capture` run one guarded foreground
  command through the local broker. MCP `terminal_input.replies` follows a
  locally enabled prompt plan. Both are workflows composed of existing `input`,
  `operation-status` and subscription calls. They have no separate RPC or dotted
  capability. See [command receipts and guided replies](CLIENTS.md#command-receipts-and-guided-replies).
- Adapter close results add `closeRequested: true` for the caller's intent.
  Observed ordinary input and output pages add `capture: "merged"`. A separate
  command capture has its own result shape, including command status and log
  completeness. Query `operation-status` for the underlying input submission.
- `--compact` and per-tool `compact: false` affect adapter presentation and delta
  negotiation. Direct IPC and relay callers consume the original schema.

## Changes in 0.3.0

- In a local operator `grant`, set `managed: true` for a [persistent authorization policy](BINDINGS.md).
  Its result adds `bindingFile`. A new broker issues a new identity under the same policy.
- A second `acquire` while leased returns `AGENT_CONTROL`, even for an identical
  principal and display name. Use the optional [conversation UUID](INPUT.md#sharing-a-client-across-conversations)
  consistently for lease, snapshot, wait, input, receipt and close operations.
  Keep it private to the conversation. A shared credential remains a shared access grant.
- The [operator recovery command](RECOVERY.md) uses normal authenticated
  attachment to a fresh private runtime. It adds no remote takeover RPC.

## Optional live deltas

Check `info.capabilities.observe` for `delta` before sending `preferDelta: true`.
Snapshot and subscribe already accept `since` for ordinary row deltas. With
`preferDelta`, the broker can also use scrolling patches and prefer a smaller
full text result when appropriate. For wait and observed input, this flag enables
patches based on `afterRevision` and the guarded `expectRevision` respectively.
The flag affects presentation while preserving input identity, lease checks and
observation timing. Without an eligible cached base, expect a full result.

For an incremental result check the instance, exact session and baseRevision.
Shift the prior rows up by `scrollUp` (default zero), then replace every
indexed row in `changes`, including newly exposed rows. Apply attributes
as well as text on structured subscriptions. Always refresh metadata and
control, even for an empty change set. Discard an uncertain base and read
again. Unrequested deltas and audit recordings keep their original format.

## Error handling

Use machine codes. Messages are diagnostic and never an authorization signal.

| Codes | Meaning |
| --- | --- |
| UNSUPPORTED_VERSION, CAPABILITY_UNAVAILABLE | No common version or a required feature is missing. |
| AUTHENTICATION_FAILED, ALREADY_AUTHENTICATED, FORBIDDEN, RESTRICTED_PROFILE | Missing/invalid credential, repeated hello, denied operation or known restricted environment. |
| UNSAFE_RUNTIME, INVALID_REGISTRATION, PRINCIPAL_NOT_FOUND | Failed private-path/IPC checks, bad discovery file or absent delegated identity. |
| INVALID_REQUEST, UNKNOWN_METHOD, INVALID_PARAMS | Envelope, dispatch or schema failure. Domain checks may further return INVALID_WAIT, INVALID_ENV, INVALID_SECRET_REF, UNKNOWN_KEY and other specific diagnostics. |
| SESSION_NOT_FOUND, VIEW_NOT_FOUND, NOT_ATTACHED, STALE_INSTANCE | Missing target, wrong binding or unverified instance. |
| CONVERSATION_REQUIRED | This agent grant requires the chat's stable UUID. Check the request arguments. |
| HUMAN_CONTROL, AGENT_CONTROL, LEASE_REVOKED, SCREEN_CHANGED, SCREEN_REQUIRED | Conflicting owner, invalid lease, stale screen or missing read after a change of owner. |
| VIEW_NOT_READY | Finish the render handshake before sending interactive input, changing control or resizing. |
| OPERATION_CONFLICT, OPERATION_LIMIT | A creation or input UUID changed meaning, or all record slots are still retained. No new action was started. |
| PRIVATE_SESSION, PRIVATE_RESIDUE | Disclosure is restricted or safe resumption could not be established. Keep control private. |
| INVALID_SECRET_SCOPE, INVALID_SECRET_REF, SECRET_LIMIT | Invalid grant, unavailable reference or registration capacity reached. |
| SESSION_EXITED, SESSION_ACTIVE, SESSIONS_RUNNING, CONFIRM_REQUIRED | Lifecycle or confirmation condition failed. |
| SESSION_CLOSING, SESSION_LOST | Closure in progress or PTY owner lost without confirmed process exit. |
| HELD_VIEW_LIMIT, ATTACH_TIMEOUT | The retained view capacity or complete attachment deadline was reached. Inspect the view and session separately. |
| SESSION_LIMIT, VIEW_LIMIT | Inspect active sessions or the session's live views. No active resources are evicted. |
| SUBSCRIPTION_LIMIT, ALREADY_SUBSCRIBED, SUBSCRIPTION_NOT_FOUND | A connection may observe up to eight distinct session IDs. Cancel only its own active subscriptions. |
| BROKER_RUNNING, BROKER_STOPPING, BROKER_START_FAILED, INVALID_LIMIT | Runtime claimed, shutdown in progress, failed startup or invalid operator capacity settings. |
| SPAWN_FAILED, PTY_WRITE_FAILED, PTY_RESIZE_FAILED, PTY_CLOSE_FAILED | Native start failed or the named operation could not be confirmed. Inspect the session before further action. |
| BROKER_UNAVAILABLE, DISCONNECTED, REQUEST_TIMEOUT, STATE_UNKNOWN | Local connection unavailable, failed send, client deadline or lost/invalid reply. Check actual state before further action. |

An observation `reason: "timeout"` is a normal result from a successful RPC.
The observation deadline can elapse even after submission succeeded. A transport
`REQUEST_TIMEOUT` or disconnect after sending can leave submission itself
unconfirmed. Query the original operation UUID on the same instance and inspect
the session before further input. For command completion, inspect the program's
own evidence or a supported [adapter capture receipt](CLIENTS.md#capture-a-foreground-command).

`info.capabilities.ptyBackend` is `conpty`, `unix` or null when unsupported.
A lost PTY has `status: "lost"`, null exit, a `lost` event with the same
fields as `exit`, and reason `lost` for waits or `session-lost` for input
observations. Filter it with `list({status:"lost"})`. Preserve its final
available screen before forgetting. See [PTY behavior](PTY.md).

## Minimal local example

Use a verified private runtime, its local endpoint and an authorized observer credential file. This Node.js example uses only the standard
library. It requests no viewer and assumes a running broker with a visible session.

```js
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

const permissionProfile = process.env.CODEX_PERMISSION_PROFILE;
if (permissionProfile !== undefined && !/^:?danger-full-access$/.test(permissionProfile)) {
  throw Error('Restricted profile');
}
const file = name => join(process.env.VTB_RUNTIME_DIR, name);
const { endpoint, protocol, runtimeId, brokerInstanceId, pid } = JSON.parse(await readFile(file('broker.json'), 'utf8'));
if (protocol !== 3 || !brokerInstanceId) throw Error('Upgrade required');
const { principalId, token } = JSON.parse(await readFile(process.env.VTB_CREDENTIAL_FILE, 'utf8'));
const socket = createConnection(endpoint);
const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
let id = 0;
async function call(method, params = {}) {
  socket.write(JSON.stringify({ id: ++id, method, params, brokerInstanceId }) + '\n');
  const reply = JSON.parse((await lines.next()).value);
  if (reply.id !== id || reply.error) throw Error(reply.error?.code || 'Invalid response');
  return reply.result;
}
try {
  const hello = await call('hello', { minProtocol: 3, maxProtocol: 3,
    principalId, token, permissionProfile, role: 'observer', requireCapabilities: ['list', 'snapshot'] });
  if (hello.protocol !== 3) throw Error('Unsupported version');
  if (hello.runtimeId !== runtimeId || hello.brokerInstanceId !== brokerInstanceId || hello.pid !== pid) throw Error('Stale instance');
  const [first] = await call('list');
  if (first) console.log((await call('snapshot', { session: first.id })).revision);
} finally {
  socket.end();
}
```

Run `npm run test:protocol` for a standalone wire client, schema checks,
malformed peers and a real synthetic PTY.
