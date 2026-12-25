# Input ownership and submission

**English** · [简体中文](INPUT.zh-CN.md) · [Bridge guide](README.md)

Use matching protocol 3 builds. In `hello.capabilities`, look for `renew`,
`operation-status`, `acquire.conversationId` and `input.handoff`. An older
broker may lack a safeguard even if it accepts the same parameters.
Never retry a rejected call without its conversation or operation ID.

## Who can write

* `acquire {session, agent, conversationId?, ttlMs?}` succeeds once when
  available. Store the returned lease in the owning conversation. Every
  acquisition during an active lease fails with `AGENT_CONTROL`, even with
  the same credential, name and conversation ID. A delegated label still
  comes from the grant. If you lost the lease or the acquisition reply,
  wait for release, expiry or an explicit human takeover and handoff.
  `renew {session, lease, generation, conversationId?, ttlMs?}` sets a fresh deadline without
  changing the generation. The default duration is 300,000 ms and the supported
  range is 1,000–3,600,000 ms. `control.expiresAt` is a UTC estimate or null.
  The broker uses elapsed time for lease and receipt deadlines. Adjusting the
  host clock cannot extend a lease or shorten the retry window.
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

After **each** acquisition, read the screen with `snapshot` or `wait` under
the new generation and conversation, or pass `includeSnapshot: true` (with
optional `history` 0–1000) to `acquire` when the broker advertises
`acquire.includeSnapshot`. Check for an unfinished command or
prompt before typing. The broker enforces this after a previous owner,
including agent release, expiry and revocation. `acquire({includeSnapshot: true})`
requires `read` (and `history` when nonzero) and omits `snapshot` when false or
omitted. A read by an observer,
another bound conversation, or while the last writer's submission is still
pending cannot satisfy this check (including an atomic `includeSnapshot` while
a prior write is still in flight). A wait started before acquisition can
still return a screen but cannot authorize the next writer. On
`SCREEN_REQUIRED` read again.
Pass `expectRevision` to reject a change between that read and submission.
The bridge never inserts a newline or clears application input on handoff.

## Sharing a client across conversations

Generate a fresh UUID for each conversation and keep it across calls and
reconnects. On builds with `create.conversationId`, include the UUID on
`create` as well. Supply the same `conversationId` on `acquire`, `snapshot`, `wait`,
`input`, `renew`, `release`, `operation-status` and agent `close`. Omitting or
changing a bound ID prevents lease use even with the original token.
Reads still follow the grant. The broker keeps the ID out of control
state, replies, events and audit metadata. A caller-supplied ID separates
cooperating conversations. For independent access or revocation, issue
[separate principal grants](ACCESS.md). Upper and lower case spellings of
the same UUID refer to the same conversation.

For a shared adapter use a [strict agent grant](ACCESS.md#shared-agent-grants).
When `access.requireConversation` is true, omitting the ID on any of these
agent operations returns `CONVERSATION_REQUIRED` before submission. The
broker cannot identify two chats that supply the same UUID. The application
must manage IDs per chat. Never substitute a process-wide default in a shared
MCP server.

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

Under the default policy, clients that omit the ID on acquisition must continue omitting it until
release. They still get exclusive acquisition, but share the principal's
unbound receipt and handoff-read scope. To migrate, retain the first lease
and use `renew` for extensions. Bind the next acquisition to a conversation.

## Once per logical action

Send `input {session, lease, conversationId?, generation?, operationId?, expectRevision?, ...}`
with one of `text`, `line` or `keys`. Keep the business UUID separately from
the wire request ID. Reformatting an operation UUID in upper or lower case
does not create a new action. Legacy callers omitting it receive the original receipt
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

### Waiting for text

Plain `wait` searches the visible screen, joining soft-wrapped rows logically so
markers split across terminal width still match. With `afterRevision` or an input's
`observe.text`, a later revision alone is insufficient. A visible occurrence
must appear or the count must increase. This ignores an old success marker
already received but still waiting for screen parsing at submission. A
guarded write also rejects a newly queued screen change with `SCREEN_CHANGED`.
Read again before deciding whether to submit a new operation.
The same match rule excludes a marker
carried forward by a redraw or scroll. An evicted baseline starts the check
at the current screen. A marker that scrolls away between frames, or is
replaced with identical text, can be missed. Use a fresh marker for each
action and build it in the program so the typed command cannot echo it, or use
`observe.afterEcho` on normal echoed shells.
Validate the exit status or expected output separately.

On `input`, text observation supports two optional fields (included in the
operation fingerprint for `OPERATION_CONFLICT` checks):

- `afterEcho: true` (`input.afterEcho`): counts non-overlapping occurrences of
  `observe.text` in the submitted command and anchors matching to the
  submission position in the normal buffer so the echoed command line alone
  cannot trigger `matched`, even across soft-wrapped rows or viewport scroll-off.
  If the submitted command contains zero occurrences of `observe.text` (for
  example, a `printf` split), matching behaves like standard text observation.
  `afterEcho` is intended for **normal echoed shells only**; when local/remote
  echo is disabled (such as `stty -echo` or password prompts), the expected echo
  never appears and observation may wait until timeout—use `quietMs` instead.
- `settleQuietMs` (`input.settleQuietMs`, integer 100–2000 ms): after the text
  matches, resets a quiet timer on each subsequent screen revision until the
  screen settles (for example, after the prompt finishes rendering) or the
  overall `timeoutMs` expires, returning the latest snapshot with
  `reason: "matched"` (an already-matched observation is never downgraded to
  `"timeout"`).

The session emits internal `decision` events at transitions and submissions
with UTC time, action, principal, session, view, generation, operation ID,
outcome and reason code. These events omit input, labels, leases and credentials.
Run `npm run test:lease` for deterministic blocking cases and a real PTY
counter through the public protocol.

## Once per terminal creation

Discover `create.once` in hello. Generate and save a new `operationId` UUID
before each logical `create`, including ordinary launches without secret
references. A caller omitting the ID makes an independent launch request.
The broker scopes the ID to the authenticated principal in this instance.
The first accepted launch binds its parameters. A repeat with the same
effective parameters joins the pending startup or returns current information
about its existing PTY. Defaults are applied before comparison, so an omitted
argument list matches an empty list. Argument order must match. Operation UUID casing and
JSON object member order are immaterial. A changed request fails with
`OPERATION_CONFLICT`. This includes changing or dropping a supplied
conversation ID. A single operation ID cannot launch another PTY under a
different conversation of the same principal. Normal create permissions and session visibility
still apply, including after credential replacement. An ordinary client
disconnect does not undo a submitted launch.

For an authorized Windows launch on 0.4.0, reuse the chat UUID `$chat` from above and save a separate creation ID. The agent needs `create` permission. To recover a missing reply, check `list` first. Do not rerun the UUID assignment for the same operation.

```powershell
$createOp = [guid]::NewGuid().ToString()
$created = vt-bridge new --conversation-id $chat --operation-id $createOp --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the original broker and list sessions before retrying' }
$created.id
```

The broker retains up to 4,096 creation records, including pending and
successful operations. Successful records last for the lifetime of the
retained session and five minutes after it is forgotten or evicted. An
exact repeat after removal fails with `SESSION_NOT_FOUND` during that
five-minute period. If the broker cannot establish startup, it reports
`STATE_UNKNOWN` and retains that outcome for five minutes. Exhaustion
refuses new IDs with `OPERATION_LIMIT`. Definite validation or startup
failures can be corrected, but any reference already consumed remains
consumed. The in-memory operation record contains identifiers, a keyed
parameter digest and pending, outcome and expiry metadata. Once a record
expires, or after broker restart, that ID has no deduplication guarantee.
Inspect session inventory before launching a new operation.
