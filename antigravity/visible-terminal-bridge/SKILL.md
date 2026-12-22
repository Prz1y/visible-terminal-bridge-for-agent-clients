---
name: visible-terminal-bridge
description: Use the shared Visible Terminal Bridge for authorized interactive SSH and test-machine operations, existing managed terminals, TUI interaction, and human-agent terminal handoff. Apply when the user asks to connect, inspect, execute, or test on a machine, or explicitly asks to share a terminal. Command-only questions do not request execution.
---

# Visible Terminal Bridge

Use the configured local `visible-terminal-bridge` MCP tools. Discover the target with `terminal_list` and read `terminal_snapshot`. Verify the machine identity and current activity before executing commands. Preserve an existing matching session. Create a new session only for authorized work.

Before any input, obtain `terminal_acquire` for the exact session and retain the returned lease. Use `terminal_input` with exactly one of `line`, `text`, or `keys`. Use `terminal_snapshot` and `terminal_wait` to determine the result. Input submission does not establish command completion; check command output, prompt return, and the task's actual acceptance evidence separately.

Human input revokes the current agent lease. If a human or another agent controls the session, continue observing and wait for explicit handoff. Do not retry through a different control route. The human may press `Ctrl+]` then `g` in the attached terminal to make the session available. Acquire a new lease after handoff and read the latest screen before acting. Release the lease with `terminal_release` when appropriate without stopping the session or its running processes.

Attach instructions for the human: run `node <checkout>/bridge/src/cli.js attach <session>` in a local visible terminal. The status bar displays the current owner and handoff shortcuts (`Ctrl+] g` grant, `Ctrl+] t` take, `Ctrl+] d` detach). Human input has priority, and disconnecting a client preserves the managed PTY while the broker is alive.

If MCP is unavailable, use the same bridge CLI directly from the local checkout (`node <checkout>/bridge/src/cli.js`). Respect the client's actual permissions, target identity, occupancy, approved scope, and evidence workflow. Use authorized batch or scripted methods when genuinely required by the task.
