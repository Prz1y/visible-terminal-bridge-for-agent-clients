# Upgrading from RC.3 to VTB 0.3.0

[简体中文](DEV-AFTER-RC3.zh-CN.md) · [Documentation](README.md)

VTB 0.3.0 keeps protocol 2. [GitHub Actions](../.github/workflows/vtb.yml) runs isolated tests on Windows, Linux and macOS with Node 20, 24 and 26. On macOS, Node 20 uses Intel and Node 24 and 26 use Apple Silicon to cover both native helpers. Windows Terminal desktop focus needs separate interactive verification.
Use matching 0.3.0 broker, viewer and agent builds. Finish active work before switching. [Installation and upgrade](bridge/RELEASE.md)

| Area | Behavior | Migration or limit |
| --- | --- | --- |
| Concurrent conversations | Only an available session can issue a lease. A second acquisition cannot retrieve it. | Keep the token in trusted memory. Pass a single [conversation UUID](bridge/INPUT.md#sharing-a-client-across-conversations) across the chat's CLI or MCP calls. Separate grants remain necessary for independent access. |
| Windows owner failure | With `VTB_RECOVERY_MS=300000` set before startup, a surviving eligible ConPTY helper can keep a child alive for five minutes awaiting an operator. | Use [local recovery](bridge/RECOVERY.md). A reboot or a killed helper cannot preserve the original PTY. No automatic replay. |
| Credential renewal | Operator-only `grant --managed` issues a fixed binding path for the local client. | Enroll once using [managed bindings](bridge/BINDINGS.md). A static instance pin continues to reject replacements. No startup service is installed. |
| Windows Terminal focus | Wait for the exact window and tab, check restored state and request activation once. | A denied foreground request can flash the taskbar. Inspect [focus reasons](bridge/VIEWER.md#windows-focus). |
| Text export | Use `output UUID --save NEW_FILE --follow --line-endings crlf` for a normalized copy. | [Default captured bytes](bridge/OUTPUT.md#export-a-crlf-text-copy) are unchanged. The option cannot distinguish an intentional doubled CR. |
| macOS startup | Check the loaded node-pty 1.1.0 Darwin helper before restoring its owner execute bit. | Only the exact, eligible release file is changed. See [limits and upstream report](bridge/PTY.md#macos-launch-helper). |

Use a fresh private runtime for each test. CI runs
`npm run test:bindings` on all platforms and `npm run test:recovery` on Windows. Both include deliberate
failure of disposable brokers. Keep them isolated. Check the existing
lease, access, adapter, compact, PTY, broker and real Windows desktop
suites separately. Record foreground denial distinctly from successful
tab selection. Verify a recovered PID and in-memory marker, quiet-time
expiry without a claimant, old-credential refusal and no replay. Keep
macOS results separate from Windows acceptance.
