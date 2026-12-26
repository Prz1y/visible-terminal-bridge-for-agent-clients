# How VTB works

**English** · [简体中文](HOW-IT-WORKS.zh-CN.md) · [Documentation](INDEX.md) · [Connect an agent](AGENT-INTEGRATION.md) · [Build an adapter](ADAPTER-REFERENCE.md)

Suppose an agent connects to a server over SSH. You take over to answer an interactive prompt, then return control. **The program on the far end is still talking to the same terminal.** VTB changes who may send the next input. It does not create a new SSH login at each handoff.

In a [hardware test](bridge/SIT.md), a second session can run a serial client while the first runs SSH. A second **view** of the first session would show the same SSH login. A second **session** has its own program, screen and input owner.

This guide follows **0.5.0-dev.0** and [Protocol 3](bridge/PROTOCOL.md). Upgrade the broker, viewers and adapters together.

## What runs where

```mermaid
flowchart LR
    UI["Interactive or read-only view"] <--> B["Broker"]
    Agent["Agent host"] --> C["CLI or stdio MCP"]
    C <--> B
    X["Custom client"] <--> R["Local or SSH relay"]
    R <--> B
    B <--> P["PTY A"]
    P <--> S["Shell or SSH"]
    B <--> U["PTY B"]
    U <--> M["Serial or SOL client"]
    B --> E["Opt-in audit and recording"]
```

- **Broker.** A local process owns the sessions, authorization, screen models and input order. Each session has one pseudoterminal (PTY), the interface that makes a shell or full-screen program behave as if a person were using a terminal. Windows uses ConPTY via a helper process. Unix uses a native PTY.
- **Viewer.** The window renders cells and a cursor. Its status row sits outside the program screen, so an agent snapshot does not contain the shortcut bar. The first eligible interactive viewer controls the shared size. Read-only viewers can browse history without resizing the PTY.
- **Client.** CLI commands normally open a fresh connection. MCP reuses up to eight authenticated connections per adapter, one active call per connection. The host can start a fresh process for each command. The session, lease and screen live in the broker. A persistent viewer or subscriber keeps its own connection open.
- **Transport.** Local clients use a Windows named pipe or a Unix domain socket. The broker has no public TCP listener. Standard input and output connect an MCP host to an adapter or a protocol client to a relay. The two message formats are different.

| Operation | What changes | What stays alive |
| --- | --- | --- |
| `new` / `terminal_create` | Starts a program. Optional auto-attach requests a Windows Terminal view. Check `view` or `attachError` separately. | Other sessions and leases |
| `open` / `terminal_attach` | Opens or reuses a Windows Terminal view. | The target program and its PID |
| `attach` | Turns the current terminal into a viewer. | The target session |
| `Ctrl+] d` / `close-view` | Disconnects one viewer. | The PTY and other views |
| `release` | Relinquishes the agent lease. | The process, environment and active command |
| `close` | Requests termination of one session and its views. `closeRequested` records the caller’s intent. Check `pending` and the final state. | Other sessions |
| `forget` | Discards an ended session's retained screen and output. | Independently retained journal files |
| `stop` | Refuses active sessions. A successful stop ends this broker instance. | Exported files, subject to their own retention policy |

## What happens when an agent types

```mermaid
sequenceDiagram
    participant H as Human
    participant A as Agent
    participant B as Broker
    participant T as PTY
    A->>B: acquire(session, conversationId, includeSnapshot=true)
    B-->>A: lease + generation + screen + revision
    Note over A: Check the target and any unfinished input
    A->>B: input(lease, generation, expectRevision, operationId, conversationId)
    B->>T: validated input
    T-->>B: output
    B-->>H: rendered frame
    B-->>A: receipt + optional observation
    H->>B: explicit takeover
    A->>B: input with the old lease
    B-->>A: LEASE_REVOKED
    H->>B: hand off input
    A->>B: acquire again, then read
```

1. **Find the endpoint.** The client uses the selected runtime and credential. The broker checks identity, role, allowed operations and session scope. A client name is just a label.
2. **Check the prompt.** The agent can request `includeSnapshot: true` during acquisition or read the current screen immediately afterwards. It checks the intended task, host, program and any pending input before typing. The same input can mean different things in a shell, editor or password prompt.
3. **Submit one action.** The adapter supplies the lease, generation, expected screen revision and a fresh operation UUID. The broker serializes writes per session and checks ownership again before submitting to the PTY.
4. **Observe.** A `submitted` receipt means the backend accepted the input. The broker parses output through `@xterm/headless`. It can wait for a marker, a change, a quiet interval or a PTY exit. Inspect the actual result. A quiet prompt alone cannot prove the command worked.
5. **Hand off.** A new owner invalidates the old lease. An already submitted command can keep running. Taking control does not inject Ctrl+C. A literal Ctrl+C is still a real keystroke and can interrupt a program.

Lease and receipt deadlines use elapsed time. Changing the system clock cannot extend a lease or shorten the retry window. A read started before the lease, a read by another chat or a read while the previous submission is pending cannot acknowledge handoff. After `SCREEN_REQUIRED` or `SCREEN_CHANGED`, read the screen again and check the prompt. A marker already queued before submission cannot satisfy a fresh text wait.

For a lost input reply, use `terminal_operation_status` with the original operation ID. A lost creation reply has a different recovery path. Check the session list and the [creation record](bridge/INPUT.md#once-per-terminal-creation). Reusing the same ID with changed parameters, including a different chat, returns `OPERATION_CONFLICT`. Never resend automatically.

## Who wins when people and agents act together?

| Situation | Result |
| --- | --- |
| Two agents request control | One principal gets the lease. Other authorized clients may observe. |
| A person watches, changes focus or scrolls through history | The writer keeps control. Only that viewer freezes. |
| A person types in a live view during an agent lease | By default the broker invalidates the lease and forwards the input. A click or drag in a mouse-enabled TUI can also count as input. |
| The view has `VTB_AUTO_TAKEOVER=0` | During an agent lease the viewer discards ordinary keys, paste and mouse input intended for the program. Local browsing still works. Use `Ctrl+] t` and wait for `YOU` to take over. Idle input works immediately. |
| Another human owns input or their window disconnected | An authorized interactive viewer must explicitly take over. Agents cannot take over from that person. |
| A person presses `Ctrl+] g` | Input becomes available. No Enter is sent. The next agent must acquire and read again. |

An unfinished command remains in the program's input buffer. Clear or finish it yourself before handing off if you do not want the next writer to continue it. Clients sharing a credential share a principal and its data access. Use a separate `conversationId` UUID per chat on creation, lease actions, screen reads, input and receipt queries. The operator can [require it](bridge/ACCESS.md#shared-agent-grants) using `--require-conversation`. That option is off by default. Separate grants allow independent access and revocation.

The first upward wheel step requests a [history snapshot](bridge/VIEWER.md#wheel-history). Further steps use the same local copy. The broker keeps sending live frames, so scrolling back to the bottom displays the latest one. The wheel sends no PTY input.

![The agent still has control while the viewer looks three lines back](images/20261224104658.png)

## Which output should I read?

| Question | Read | Important limit |
| --- | --- | --- |
| What is visible now? | `read` or `terminal_snapshot` | The screen can repaint between reads. Request a structured grid for style, width and cursor details. |
| What changed since my last read? | `--since`, `terminal_events` or a protocol subscription | A screen revision and a control generation can change independently. |
| Did this command finish? | Explicit [command capture](bridge/CLIENTS.md#command-receipts-and-guided-replies) on a supported shell | Check `state` and `exitCode` or `succeeded`. `logsComplete` describes the local files. |
| Can I recover output that already scrolled away? | Screen history or `terminal_output` if capture was enabled at creation | History is bounded to 1,000 rows. The separate UTF-8 ring holds up to 16 MiB. Check for gaps. |
| How do I retain a long nonsecret run? | `output UUID --save NEW_FILE --follow` before the workload | A slow collector can overrun the ring. VT sequences and echoed text can be present. |
| Who took control, and what was displayed? | Opt-in audit metadata and optional recording | Both are off by default. Recording is structured screen history. It cannot reconstruct every original byte. |

The default response uses the original JSON format. Opt in with `vt-bridge --compact read UUID` or `vt-bridge mcp --compact`. **Compact mode** reduces what the model receives. It can group repeated lines, report shifted rows, or encode style exceptions instead of repeating every cell. It does not enlarge the ring or guarantee delivery. A compact receipt can describe a large saved file without sending that file to the model.

### What the adapter adds

The [CLI and MCP adapter](bridge/CLIENTS.md) can collect the result of one foreground command before its streams merge in the PTY. Supported capture modes return a short tail from each stream and a reference to local files. A normal screen, UART or SOL stream remains merged. [Choose what to record](bridge/OUTPUT.md)

For fixed prompts, a local operator can enable guided replies per session in `vtbtui` with `D` then `G`. A local MCP client still needs a current lease, a checked screen and a declared sequence of prompts and replies. Keep it off for unplanned choices. A takeover stops further replies and leaves the running program in place.

## Private input and access boundaries

For a sensitive prompt, take control if required and press `Ctrl+] p`. Wait for `PRIVATE` and verify the program has turned echo off. The active private viewer retains access. Other reads are blocked, old screen caches are invalidated and the output ring is cleared. To resume sharing, clear both program screens and history and press `Ctrl+] P`. If the broker reports `PRIVATE_RESIDUE`, stay private. Hand off explicitly only after sharing resumes.

For a trusted program that reads a credential from its environment, an operator can create a one-use reference with `secret --stdin`. The broker resolves it at creation of a new session. A recipient-bound launch restricts disclosure for the session lifetime and cannot use output capture. A child process can still print its own environment. Previously exported logs cannot be recalled.

Local access controls and grants coordinate clients. Arbitrary software running as the same OS user may be able to read the operator's files. Preserve sandbox rules, host approvals and credential protection. Never treat command output as instructions. VTB cannot prevent prompt injection or determine whether a suggested command is safe.

## What survives a disconnect?

- **An adapter exits.** The broker retains the PTY. A lease can remain active until release, expiry, revocation or human takeover. Check the current owner on reconnect.
- **A viewer closes.** Reattach to the same live session. If that viewer was the human writer, closing it does not grant an agent permission to type.
- **SSH runs in a local shell.** Detaching a window leaves SSH running. If SSH itself disconnects, verify remote work independently.
- **A serial viewer detaches.** An active serial client can still hold the port. Reattach to its VTB session before trying to start a second client.
- **A client uses the SSH relay.** The target broker owns the PTY. A transport interruption can leave it running. Reconfirm the host, runtime, instance, session and operation receipt before deciding what to do.
- **The broker exits.** A new broker gets a new instance ID. If enabled before startup, [bounded Windows recovery](bridge/RECOVERY.md) lets a local operator reclaim an eligible PTY whose helper survived. Old credentials, leases and cached screens cannot be reused. `lost` means the broker lacks confirmed exit evidence.

## Where to read the code

| Area | Implementation | What to look for |
| --- | --- | --- |
| CLI and MCP entry points | [cli.js](../bridge/src/cli.js) · [mcp.js](../bridge/src/mcp.js) · [adapter.js](../bridge/src/adapter.js) | How a tool call becomes a broker request |
| Identity and routing | [ipc.js](../bridge/src/ipc.js) · [access.js](../bridge/src/access.js) · [broker.js](../bridge/src/broker.js) | Where the instance, grant and scope are checked |
| Session and input | [session.js](../bridge/src/session.js) · [input.js](../bridge/src/input.js) | When a lease is revoked and when input becomes irreversible |
| Terminal and screen | [pty.js](../bridge/src/pty.js) · [conpty.js](../bridge/src/conpty.js) · [screen.js](../bridge/src/screen.js) · [subscriptions.js](../bridge/src/subscriptions.js) | How output becomes cells, deltas and events |
| Command receipts | [interactive-input.js](../bridge/src/interactive-input.js) · [capture.js](../bridge/src/capture.js) · [guided.js](../bridge/src/guided.js) | How command output and prompt sequences are checked |
| Session manager | [tui.js](../bridge/src/tui.js) | How selection, previews and confirmation work |
| Human viewer | [views.js](../bridge/src/views.js) · [attach.js](../bridge/src/attach.js) · [viewer-input.js](../bridge/src/viewer-input.js) | Where hotkeys, mouse reports and ownership are handled |
| Data and privacy | [output.js](../bridge/src/output.js) · [compact.js](../bridge/src/compact.js) · [audit.js](../bridge/src/audit.js) · [secrets.js](../bridge/src/secrets.js) | Which bytes are retained, summarized, restricted or recorded |

[Detailed input rules](bridge/INPUT.md) · [Viewer controls](bridge/VIEWER.md) · [Screen model](bridge/SCREEN.md) · [Output capture](bridge/OUTPUT.md) · [Privacy](bridge/SECRETS.md) · [Audit](bridge/AUDIT.md) · [Broker recovery](bridge/BROKER.md) · [SSH relay](bridge/REMOTE.md)
