# Structured screens and read-only subscriptions

**English** · [简体中文](SCREEN.zh-CN.md) · [Bridge guide](README.md)

Use matching protocol 3 broker and client builds. Negotiate `snapshot` for a
single read and `subscribe` plus `unsubscribe` for a persistent screen feed via
`hello.requireCapabilities`. Export the machine-readable schemas with
`node src/schema.js`. The public contract uses zero-based rows and columns.

## Snapshot

A plain `snapshot({session})` returns text `lines`, cursor, modes, session and
control metadata. This is generally sufficient for a shell prompt, logs or
command output. CLI `read UUID --structured`, MCP `terminal_snapshot` with
`structured: true` and raw `snapshot({session, structured: true})` add `grid`
to full snapshots when the application needs precise cell positions and attributes.
Each grid row has `wrapped` and `runs`. Read the runs left to right. Each cell is
one string and occupies `width` columns (1 or 2). A wide character consumes
both columns without a second placeholder. Keep all combining code points
in their original cell. An empty string occupies a blank column. Text
`lines` omit trailing empty cells and preserve explicitly written spaces.
The broker uses the width and combining behavior of the installed
`@xterm/headless`, which can differ from a particular viewer's font or
Unicode version.

```json
{"wrapped":false,"runs":[{"width":2,"cells":["界"],"fg":"#0a141e","bg":44,"styles":["bold","underline"]},{"width":1,"cells":["A","é",""]}]}
```

Omitted `fg` or `bg` means terminal default. Numbers are palette indexes
0–255 and strings are RGB hex. Indexes 0–7 are standard ANSI colors, 8–15
are bright colors and 16–255 are extended colors. Keep palette indexes and
`bold` as independent attributes so the viewer can apply its palette and
bold-bright behavior. Absent `styles` means no attributes.
Styles are bold, dim, italic, underline, blink, inverse, invisible,
strikethrough and overline. No hyperlink target, raw OSC or device control
string is replayed to a viewer. A viewer gets this same grid and sanitized
SGR `rows` for compatibility. Treat all text as untrusted data.

`cursor` includes `col`, `row` and `visible`. A pending wrap can put `col`
one past the last column. `buffer` is `normal` or `alternate`. `modes`
contains `applicationCursorKeys`, `applicationKeypad`, `bracketedPaste`,
`sendFocus`, `mouseTracking` and `sgrMouse`. Headless 6's public parser
callbacks expose DECSET/DECRST changes for visibility and SGR cell mouse
encoding. Pixel mouse reporting, cursor shape and blink phase are outside
this model. Device queries are answered by the broker's parser only.

An optional `history` count of 1–1000 requires `history` permission and
returns the last available scrollback text lines with a full viewport.
The history may be shorter than requested if fewer lines are retained or the
alternate buffer is active. Scrollback is separate from cached viewport revisions
and cannot populate a later caller's history through the snapshot cache.
`wait` and input `observe` use the same text screen, joining soft-wrapped rows
(`wrapped: true`) logically without artificial newlines when matching text. A
match, echo, quiet interval or revision change says nothing about command success.

For an [agent grant requiring a conversation](ACCESS.md#shared-agent-grants),
include `conversationId` on `snapshot` and `wait`. Subscription events cannot
acknowledge a handoff. Read again under the current lease.

## Subscription and recovery

`subscribe({session, since?, preferDelta?})` requires scoped `read` access.
For a fresh viewer omit `since`. The result contains a connection-bound
`subscriptionId` and an initial structured `snapshot`, which can be a delta if
the supplied `since` is a cached structured revision. One subscription per session and eight per connection are
allowed. `unsubscribe({subscriptionId})` on that same connection returns
`{unsubscribed:true}`. Disconnect and terminal forget also remove subscriptions.
Neither registration nor observation creates a view, changes size, owns a
lease or submits keystrokes.

The broker sends `screen` events in standard connection sequence order with
`viewId:null`, `subscriptionId`, `info` and `kind`. Use `info.control` and
`info.status` for control generation and session state. The initial snapshot
and the latest event's info are authoritative even if the screen revision
has stayed unchanged.

| Kind | Meaning |
| --- | --- |
| change | A new structured snapshot or delta. Multiple writes can share one render tick. |
| control | Lease or human state changed. No screen payload. |
| closing, close-failed | Follow the actual session state, including a failed close. |
| exited, lost | Final state with a last snapshot when authorized. Lost has no confirmed exit. |
| privacy | Discard cached content. The event carries a fresh full viewport only if disclosure is permitted. |
| forgotten | The subscription has ended. |

Keep one model per instance, session and subscription. A full snapshot
(`incremental:false`) replaces the previous model. To apply a delta, check
the session, require `baseRevision === model.revision` and shift the previous text
and grid rows up by `scrollUp` (zero when absent). Then replace each
`lines[change.row]` with `change.text` and `grid[change.row]` with
`change.cells`, and copy the new revision, cursor, modes and metadata.
An empty change list is valid. Style changes alone can replace rows.
Text-only `snapshot` omits the grid and cell changes. A full input observation
or wait can omit `incremental` entirely, so treat `incremental: true` as the
explicit signal to apply a patch.

For example, a four-row text base `['A', 'B', 'C', 'D']` at revision 10 can be
updated by the following fields from a delta.

```json
{"incremental":true,"baseRevision":10,"revision":11,"scrollUp":1,"changes":[{"row":3,"text":"E"}]}
```

The resulting rows are `['B', 'C', 'D', 'E']`. With a structured patch, row 3
would also contain `cells` for the replacement. Always apply the newly returned
metadata irrespective of the change count.

Pass `since` only for a retained model of the same session and instance.
The broker shares the cache across reads of that session. It holds up to 32
revisions, fewer for large grids. A requested base may already have been evicted. Resize,
buffer switching, history requests, privacy transitions, a text-only base
for a rich request or a missing revision force a full response. A reconnect
starts a new event sequence. After a sequence gap or wrong base, discard
the model and subscribe again without `since`. Compare all events on the
connection, including viewer and lifecycle events, before filtering by
subscription. If the old connection remains open, unsubscribe before starting
another subscription for that session. An old instance guard fails with
`STALE_INSTANCE`. Rediscover and explicitly select the new target before
requesting a full screen.

Set `preferDelta: true` when `info.capabilities.observe` includes `delta` to
enable `scrollUp` optimization and patches for guarded observations. CLI
`--compact` and compact MCP negotiate this behavior and may also shorten
text and layout fields. See [compact response decoding](CLIENTS.md#smaller-agent-responses).

On backpressure the broker holds one resync request per observer. The next
drain sends the latest authorized full screen. Control, privacy and lifecycle
notifications retain their order. The protocol's 8 MiB send limit disconnects
an overflowing peer, including a single overlarge message. Reconnect to
obtain current state. Recovering recorded transitions during disconnection requires an enabled
[audit journal](AUDIT.md). Its cursor and retention are independent of the
screen feed. For continuous SOL or test-console output, see [PTY output
capture](OUTPUT.md) for byte-based export.

For one bounded observation through CLI/MCP, use `events` or `terminal_events`.
Pass the last screen revision and control generation together, then use the
returned screen or event as the next base. See [bounded reads](CLIENTS.md#bounded-reads).
A passive feed cannot acknowledge the agent's handoff read.

Run `node test/screen.js` for the parser, renderer, disclosure and slow
reader checks, then `node test/screen-wire.js` in an authorized test
environment for the real PTY and public protocol fixture.
