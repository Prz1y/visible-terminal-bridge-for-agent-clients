# Upgrading from RC.3 to VTB 0.3.0

[简体中文](DEV-AFTER-RC3.zh-CN.md) · [Documentation](INDEX.md)

**Archived migration note.** This page covers [0.3.0 RC.3 to 0.3.0](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.3.0). For 0.5.0-dev.0, follow the [current installation guide](bridge/RELEASE.md) and [Protocol 3 feature list](bridge/PROTOCOL.md#protocol-3-feature-discovery). The links in the table point to the current explanations of each feature.

VTB 0.3.0 keeps protocol 2. [The 0.3.0 CI workflow](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/v0.3.0/.github/workflows/vtb.yml) ran isolated tests on Windows, Linux and macOS with Node 20, 24 and 26. On macOS, Node 20 used Intel and Node 24 and 26 used Apple Silicon to cover both native helpers. Windows Terminal desktop focus needs separate interactive verification.
Use matching 0.3.0 broker, viewer and agent builds. Finish active work before switching. [Installation and upgrade](bridge/RELEASE.md)

| Area | Behavior | Migration or limit |
| --- | --- | --- |
| Concurrent conversations | Only an available session can issue a lease. A second acquisition cannot retrieve it. | Keep the token in trusted memory. Pass a single [conversation UUID](bridge/INPUT.md#sharing-a-client-across-conversations) across the chat's CLI or MCP calls. Separate grants remain necessary for independent access. |
| Windows owner failure | With `VTB_RECOVERY_MS=300000` set before startup, a surviving eligible ConPTY helper can keep a child alive for 5 minutes awaiting an operator. | Use [local recovery](bridge/RECOVERY.md). A reboot or a killed helper cannot preserve the original PTY. No automatic replay. |
| Credential renewal | Operator-only `grant --managed` issues a fixed binding path for the local client. | Configure the returned `bindingFile` once using [managed bindings](bridge/BINDINGS.md). A static instance pin continues to reject replacements. No startup service is installed. |
| Windows Terminal focus | Wait for the exact window and tab, check restored state and request activation once. | A denied foreground request can flash the taskbar. Inspect [focus reasons](bridge/VIEWER.md#windows-focus). |
| Text export | Use `output UUID --save NEW_FILE --follow --line-endings crlf` for a normalized copy. | [Default captured bytes](bridge/OUTPUT.md#export-a-crlf-text-copy) are unchanged. The option cannot distinguish an intentional doubled CR. |
| macOS startup | Check the loaded node-pty 1.1.0 Darwin helper before restoring its owner execute bit. | Only the exact, eligible release file is changed. See [limits and upstream report](bridge/PTY.md#macos-launch-helper). |

## Recovery checklist

1. Only a surviving process can be reclaimed. After a reboot, job cleanup or helper exit the original PTY and SSH connection are gone. Use a remote persistent runner if the task needs to survive a workstation reboot.
2. In the original runtime run `vt-bridge recover`, verify the source and run `vt-bridge recover OLD_SESSION_UUID` as the local operator. The new private runtime and session UUID have no old credentials, leases, screen cache or receipts. Check for unfinished input before pressing Enter. Request a safe redraw if needed.
3. Wait for the program to clear sensitive screens and history before pressing Ctrl+] then P. The agent must wait for an explicit handoff.

Use a fresh private runtime for each test. CI runs
`npm run test:bindings` on all platforms and `npm run test:recovery` on Windows. Both include deliberate
failure of disposable brokers. Keep them isolated. Check the existing
lease, access, adapter, compact, PTY, broker and real Windows desktop
suites separately. Record foreground denial distinctly from successful
tab selection. Verify a recovered PID and in-memory marker, quiet-time
expiry without a claimant, old-credential refusal and no replay. Keep
macOS results separate from Windows acceptance.
