# Input ownership and submission

Use matching protocol 2 builds. Discover `renew` and `operation-status` in
hello. The method list alone does not identify brokers that support
`conversationId`. Older strict brokers reject this field with `INVALID_PARAMS`.
Upgrade the broker before using it. Never retry a rejected call without the ID.

## Who can write

* `acquire {session, agent, conversationId?, ttlMs?}` succeeds once when
  available. Store the returned lease in the owning conversation. Every
  acquisition during an active lease fails with `AGENT_CONTROL`, even with
  the same credential, name and conversation ID. A delegated label still
  comes from the grant. If you lost the lease or the acquisition reply,
  wait for release, expiry or an explicit human takeover and handoff.
  `renew {session, lease, generation, conversationId?, ttlMs?}` sets a fresh deadline without
  changing the generation. The default duration is 300,000 ms and the supported
  range is 1,000–3,600,000 ms. `control.expiresAt` is UTC or null.
* The broker checks expiry at admission and at submission. Release, expiry,
  credential rotation or revocation invalidate the lease. Disconnecting one
  short-lived connection leaves the lease usable with the original token,
  principal and conversation binding.
  Running programs are unaffected. An agent closing a running session still
  needs the current lease, its close permission and explicit confirmation.
* By default a human key or Ctrl+] t takes control immediately from an agent.
  With [automatic takeover disabled](VIEWER.md#automatic-takeover), only Ctrl+] t takes over during the lease.
  The broker rejects implicit input with `TAKEOVER_REQUIRED` and keeps the original lease. Only the
  current human view can type. Another authorized human view must explicitly
  take over with Ctrl+] t, including after the current view disconnects.
  Disconnection keeps human ownership with `disconnected: true`. Watching,
  changing focus and terminal device answers never take control.
* Ctrl+] g hands off **the current input context**, including any unfinished
  editing. It runs after the view's preceding writes. No newline, interrupt
  or editing key is added. A generic PTY cannot report all application edit
  buffers. Keep control if the context is unsuitable for handoff.
  The new holder must acquire, then obtain a snapshot or wait result under
  that generation and conversation with input permission before the first
  write. Passive reads by observers do not satisfy this step. Otherwise input fails with
  `SCREEN_REQUIRED`. An optional `expectRevision` further pins the screen.

## Sharing a client across conversations

Generate a fresh UUID for each conversation and keep it across calls and
reconnects. Supply the same `conversationId` on `acquire`, `snapshot`, `wait`,
`input`, `renew`, `release`, `operation-status` and agent `close`. Omitting or
changing a bound ID prevents lease use even with the original token.
Reads still follow the grant. The broker keeps the ID out of control
state, replies, events and audit metadata. A caller-supplied ID separates
cooperating conversations. For independent access or revocation, issue
[separate principal grants](ACCESS.md).

With a shared MCP server, pass the UUID in the arguments of each relevant
tool. Neither the adapter process nor its `--agent` label identifies a chat.
For CLI calls, use `--conversation-id UUID` or set `VTB_CONVERSATION_ID` in
the conversation's own environment. The option takes precedence. Never set
one shared value for the entire client. In PowerShell, keep the value in a
conversation-local variable and pass the lease through stdin.

```powershell
$chat = [guid]::NewGuid().ToString()
$held = vt-bridge acquire $id --agent review --conversation-id $chat | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not acquire input' }
vt-bridge read $id --conversation-id $chat
$held.lease | vt-bridge renew $id --lease-stdin --generation $held.control.generation --conversation-id $chat
$held.lease | vt-bridge release $id --lease-stdin --conversation-id $chat
```

Clients that omit the ID on acquisition must continue omitting it until
release. They still get exclusive acquisition, but share the principal's
unbound receipt and handoff-read scope. To migrate, retain the first lease
and use `renew` for extensions. Bind the next acquisition to a conversation.

## Once per logical action

Send `input {session, lease, conversationId?, generation?, operationId?, expectRevision?, ...}`
with one of `text`, `line` or `keys`. Keep the business UUID separately from
the wire request ID. Legacy callers omitting it receive the original receipt
without deduplication. A supplied ID appears in the receipt.

The broker retains up to 4,096 explicit operations per session in memory for
five minutes after settlement, including rejected and cancelled requests.
In-flight entries remain until settled. Capacity exhaustion refuses new IDs
with `OPERATION_LIMIT`. An exact repeat under the same principal and conversation
joins the submission or retrieves its result. The lease, generation, input, revision
guard and observation options must match or the broker rejects it with
`OPERATION_CONFLICT`. A repeated observation reads live state. No input body,
lease value or screen is retained in the operation record.

Query `operation-status {session, operationId, conversationId?}` on the same
broker instance, including after release. A different conversation cannot
retrieve that receipt. It gets its own record or `unknown`.
Results include the IDs, state, generation, pre-write revision and reason.
Unavailable fields are null. The session's ordered submission path distinguishes
these states.

| State | Evidence |
| --- | --- |
| queued | Accepted for checks. Cancellation, handoff, expiry, stale screen or loss of authorization can still prevent submission. |
| rejected, cancelled | The broker did not send this operation to the PTY backend. |
| sent | The broker handed the bytes to the backend. On Windows the ConPTY helper's acknowledgement is outstanding. |
| submitted | The native write call accepted the data. The command's outcome is separate. |
| unknown | Acknowledgement was lost or no retained record is available for this principal and conversation. |

Treat a stale instance, forgotten session, expired record or missing receipt
as unknown. Never replay automatically. An expired ID has no deduplication
guarantee. An observation timeout says nothing about command completion.
Only submission waits on preceding backend acknowledgements. Read-only
observation can continue across handoff without gaining further write access.

The session emits internal `decision` events at transitions and submissions
with UTC time, action, principal, session, view, generation, operation ID,
outcome and reason code. These events omit input, labels, leases and credentials.
Run `npm run test:lease` for deterministic blocking cases and a real PTY
counter through the public protocol.
