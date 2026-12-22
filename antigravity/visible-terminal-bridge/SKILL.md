---
name: visible-terminal-bridge
description: Use the shared Visible Terminal Bridge for authorized interactive SSH and test-machine operations, existing managed terminals, TUI interaction, and human-agent terminal handoff. Apply when the user asks to connect, inspect, execute, or test on a machine, or explicitly asks to share a terminal. Command-only questions do not request execution.
---

# Visible Terminal Bridge

Use the configured local `visible-terminal-bridge` MCP tools. Start with `terminal_info` for runtime identity, Node and CLI paths, capabilities and write mode. Use `terminal_list` with `{"status":"active"}` and read `terminal_snapshot`. Verify machine identity, current activity and the exact session ID. Preserve an existing matching session. Create a new session only for authorized work.

Check `views` before `terminal_attach`. Supply `tabOf` with an attached bridge view ID to open a tab. Verify `state=attached`. Use `terminal_focus` and inspect `focused` and `reason`. Use `terminal_close_view` with the exact `viewId` to detach just that viewer. Avoid launching a long-lived viewer directly from a transient `run_command`. If a job or desktop policy prevents persistence, report it and use an authorized operator-started `start --foreground` or manual `attach SESSION`.

Obtain `terminal_acquire` for the exact session and retain the lease. Send exactly one of `line`, `text` or `keys` with `terminal_input`. Optionally include `observe` with `{}` for change, `{"text":"unique output marker","timeoutMs":10000}` for literal output, `{"quietMs":250}` for quiet after change or `{"exit":true}` for PTY exit. Inspect `reason`, `snapshot` and the command's actual evidence. Echo or quiet cannot prove completion. After timeout use `terminal_snapshot` or `terminal_wait` without resending.

Keep credential values out of shell lines, process arguments, MCP parameters and logs. Use an approved local operator's one-use `secret --stdin` reference in `terminal_create.envRefs` for a trusted new program. Use `wsl: true` for WSL forwarding and the program's documented environment mechanism. This cannot change the environment of an existing shell.

Human input revokes the current agent lease. If a human or another agent controls the session, continue observing and wait for explicit handoff. Do not retry through a different control route. The human may press `Ctrl+]` then `g` in the attached terminal to make the session available. Acquire a new lease after handoff and read the latest screen before acting. Release the lease with `terminal_release` when appropriate without stopping the session or its running processes.

The status bar displays the owner and handoff shortcuts (`Ctrl+] g` grant, `Ctrl+] t` take, `Ctrl+] d` detach). Only on explicit user authorization use `terminal_close` with the session UUID, current lease and `confirm: true`. Check `pending`, `status` and `exit`. Retrieve evidence before `terminal_forget` on a specific exited session.

For local CLI calls use `nodePath` and `cliPath` from `terminal_info` and the same `VTB_RUNTIME_DIR`. Without MCP use `vt-bridge info` if installed or `node <checkout>/bridge/src/cli.js info`, then `list --status active`. Do not inspect process arguments for discovery. Respect the client's actual permissions, target identity, occupancy, approved scope and evidence workflow. Use authorized batch or scripted methods when genuinely required by the task.
