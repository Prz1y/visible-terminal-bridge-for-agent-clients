# Input ownership and submission

Use matching protocol 2 candidate builds. Discover `renew` and
`operation-status` in hello before relying on this revision. Control adds
`viewId`, `disconnected` and `expiresAt` to the earlier candidate.

## Who can write

* `acquire {session, agent, ttlMs?}` binds the authenticated principal and
  effective agent label. Reconnecting or acquiring again under the same identity
  returns the current lease without extending it. A different owner must wait.
  `renew {session, lease, generation, ttlMs?}` sets a fresh deadline without
  changing the generation. The default duration is 300,000 ms and the supported
  range is 1,000–3,600,000 ms. `control.expiresAt` is UTC or null.
* The broker checks expiry at admission and at submission. Release, expiry,
  credential rotation or revocation invalidate the lease. Disconnecting one
  short-lived connection leaves the lease usable by the same principal.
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
  that generation before the first write. Otherwise input fails with
  `SCREEN_REQUIRED`. An optional `expectRevision` further pins the screen.

## Once per logical action

Send `input {session, lease, generation?, operationId?, expectRevision?, ...}`
with one of `text`, `line` or `keys`. Keep the business UUID separately from
the wire request ID. Legacy callers omitting it receive the original receipt
without deduplication. A supplied ID appears in the receipt.

The broker retains up to 4,096 explicit operations per session in memory for
five minutes after settlement, including rejected and cancelled requests.
In-flight entries remain until settled. Capacity exhaustion refuses new IDs
with `OPERATION_LIMIT`. An exact repeat under the same principal joins the
submission or retrieves its result. The lease, generation, input, revision
guard and observation options must match or the broker rejects it with
`OPERATION_CONFLICT`. A repeated observation reads live state. No input body,
lease value or screen is retained in the operation record.

Query `operation-status {session, operationId}` on the same broker instance.
Results include the IDs, state, generation, pre-write revision and reason.
Unavailable fields are null. The session's ordered submission path distinguishes
these states.

| State | Evidence |
| --- | --- |
| queued | Accepted for checks. Cancellation, handoff, expiry, stale screen or loss of authorization can still prevent submission. |
| rejected, cancelled | The broker did not send this operation to the PTY backend. |
| sent | The broker handed the bytes to the backend. On Windows the ConPTY helper's acknowledgement is outstanding. |
| submitted | The native write call accepted the data. The command's outcome is separate. |
| unknown | Acknowledgement was lost or no retained record is available for this principal. |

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
