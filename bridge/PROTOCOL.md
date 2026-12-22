# VTB protocol 2 (candidate)

Application releases use package versions. Protocol 2 is an independent wire contract,
pending final compatibility review in M12. The [contract](src/protocol.js) defines
all method parameters, results, errors and events. From this directory export a
standalone JSON Schema (draft 2020-12) with `node src/schema.js` or
`npm run --silent schema`. Use `$defs["request.<method>"]`, `$defs["success.<method>"]`,
`$defs.error` and `$defs.event`. The success definition follows the method recorded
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
  `maxProtocol`, credentials and optional `requireCapabilities` (method names).
  The only supported version is 2. Success returns the selected version, runtime
  identity and supported methods. Check `info.capabilities` for platform-specific
  features. Support alone grants no permission. One successful hello per connection.
- Protocol 1 has no acceptable implicit negotiation. A missing range or a disjoint
  range fails with `UNSUPPORTED_VERSION`. Upgrade the broker and adapters together
  after intentionally finishing old sessions. New clients reject a v1 hello response.
  Unknown methods and fields are rejected. Negotiate new optional methods first.
  Incompatible envelope, field or semantic changes require a new protocol version.
- `runtimeId` identifies a location. `brokerInstanceId` identifies a process,
  currently null pending M04. Supplying a UUID guard in the request envelope fails
  closed with `STALE_INSTANCE` while the instance cannot be verified.
- A session UUID appears as `id` in session records, `session` in method parameters
  and receipts, and `sessionId` on views and events. A view UUID is `viewId`.
  Display names only aid discovery. Adapters resolve supported name arguments
  through list before sending the exact ID. Forget and MCP close always require IDs.
- `open.requestId` is a business operation key scoped to the session, surface
  kind and target window. It coalesces opening/attached views and defaults to
  `default`. A transport ID never deduplicates input. No general operation ID,
  durable receipt or command-completion claim exists here.
- Viewer events use `{event, runtimeId, brokerInstanceId, sessionId, viewId, sequence, ...}`.
  Sequence starts at 1 and increases per connection in send order. Correlate by
  view and session, including events during attach. `frame`, `control` and `exit`
  carry respectively `frame`, `control` and `info`. `detach` has no payload.
  Screen revision tracks parsed output and resize, control generation tracks
  handoffs. Neither counts events. Reconnect with a fresh snapshot. Subscriptions
  and persistence belong to M07 and M08.

## Methods and authorization

| Methods | Semantics |
| --- | --- |
| ping, info, list | Health, implementation and feature discovery, session and view inventory. |
| snapshot, wait | Full screen, cached delta or literal wait. History forces a full screen. Wait defaults to 10 s, up to 300 s. |
| create, secret | Start one PTY (agent/control) or register a one-use value (control). |
| acquire, release, input | Agent only. One of text, one line or named keys. Optional revision guard and one observation mode. Quiet must be shorter than timeout. |
| open, focus, close-view | Agent/control. Check state and reason. Closing a view preserves the PTY. |
| attach, view-ready, detach | Human. Bind a view, acknowledge rendering, release the connection's view. Omit viewerPid for an immediately ready manual view. |
| human-input, human-takeover, human-grant, resize | Only on the bound view. Actual input takes control. Primary viewer sizes the PTY. |
| close, forget, stop | Agent close needs confirm and matching current lease for a running PTY. Local control may explicitly close. Forget requires exit. Only control may stop an idle broker. |

## Error handling

Use machine codes. Messages are diagnostic and never an authorization signal.

| Codes | Meaning |
| --- | --- |
| UNSUPPORTED_VERSION, CAPABILITY_UNAVAILABLE | No common version or a required feature is missing. |
| AUTHENTICATION_FAILED, ALREADY_AUTHENTICATED, FORBIDDEN, RESTRICTED_PROFILE | Missing/invalid credential, repeated hello, denied operation or known restricted environment. |
| INVALID_REQUEST, UNKNOWN_METHOD, INVALID_PARAMS | Envelope, dispatch or schema failure. Domain checks may further return INVALID_WAIT, INVALID_ENV, INVALID_SECRET_REF, UNKNOWN_KEY and other specific diagnostics. |
| SESSION_NOT_FOUND, VIEW_NOT_FOUND, NOT_ATTACHED, STALE_INSTANCE | Missing target, wrong binding or unverified instance. |
| HUMAN_CONTROL, AGENT_CONTROL, LEASE_REVOKED, SCREEN_CHANGED | Conflicting owner, invalid lease or stale screen. Read current state. |
| SESSION_EXITED, SESSION_ACTIVE, SESSIONS_RUNNING, CONFIRM_REQUIRED | Lifecycle or confirmation condition failed. |
| BROKER_UNAVAILABLE, DISCONNECTED, REQUEST_TIMEOUT, STATE_UNKNOWN | Local connection unavailable, failed send, client deadline or lost/invalid reply. Check actual state before further action. |

An observation `reason: "timeout"` is a successful reply. A submission receipt
only confirms submission. Client timeout or disconnect after sending leaves the
outcome unknown. Never infer remote completion or automatically repeat input.

## Minimal local example

Use an authorized private registration. This Node.js example uses only the standard
library. It requests no viewer and assumes a running broker with a visible session.

```js
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

const file = name => join(process.env.VTB_RUNTIME_DIR, name);
const { endpoint, token } = JSON.parse(await readFile(file('broker.json'), 'utf8'));
const socket = createConnection(endpoint);
const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
let id = 0;
async function call(method, params = {}) {
  socket.write(JSON.stringify({ id: ++id, method, params }) + '\n');
  const reply = JSON.parse((await lines.next()).value);
  if (reply.id !== id || reply.error) throw Error(reply.error?.code || 'Invalid response');
  return reply.result;
}
try {
  const hello = await call('hello', { minProtocol: 2, maxProtocol: 2,
    token, role: 'agent', requireCapabilities: ['list', 'snapshot'] });
  if (hello.protocol !== 2) throw Error('Unsupported version');
  const [first] = await call('list');
  if (first) console.log((await call('snapshot', { session: first.id })).revision);
} finally {
  socket.end();
}
```

Run `npm run test:protocol` for a standalone wire client, schema checks,
malformed peers and a real synthetic PTY.
