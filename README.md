# Visible Terminal Bridge (VTB)

**English** · [简体中文](doc/README.zh-CN.md) · [Codex](doc/codex/README.md) · [Antigravity](doc/antigravity/README.md) · [CLI and MCP](doc/bridge/README.md) · [Documentation](doc/INDEX.md)

VTB lets you and an AI agent share a terminal. For example, an agent starts a test over SSH and the script asks which network interface to use. You can type your choice in the terminal and hand control back to the agent. The SSH connection stays open.

Several windows can show the same output. Only one person or agent can type at a time. A local process called the broker keeps the session alive, so you can close the window and reconnect later while the broker and shell are running.

[Download 0.4.0 (stable)](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.4.0) · [Run 0.4.0 from source](#try-it-on-windows-11)

## Who can type?

The bottom row shows who has control. Here is how it looks in Windows Terminal.

| Status | Meaning |
| --- | --- |
| ![AGENT codex](doc/images/20261224103652.png) | Codex has control. By default, you can take over by typing. |
| ![AGENT antigravity](doc/images/20261224103615.png) | Antigravity has control. The name changes with the active client. |
| ![YOU](doc/images/20261224103600.png) | This window has control. Press `Ctrl+]`, release it, then press `g` to hand off. |
| ![AVAILABLE](doc/images/20261224103607.png) | You can type immediately. An agent must request control first. |

In VTB 0.4.0, scroll up to [review earlier output](doc/bridge/VIEWER.md#wheel-history) without taking control. Scroll to the bottom or press `Esc` to return live. To select text, press `Ctrl+]` then `c` at the current position.

On **0.3.0**, use `Ctrl+]` then `c` and page with `PgUp/PgDn`. Windows Terminal can turn the wheel into arrow keys in that version and interrupt an agent's control.

To prevent accidental takeovers, set `VTB_AUTO_TAKEOVER=0` in the client opening the view. While an agent holds the lease, press `Ctrl+]`, release it, then press `t`. Wait for `YOU` before typing. Blocked keys are discarded. [Takeover settings](doc/bridge/VIEWER.md#automatic-takeover)

## Try it on Windows 11

This local demo uses Git, Node.js 20 or newer with npm, PowerShell and Windows Terminal (`wt.exe`). Node.js 24 or 26 works for the client guides too. You can try the handoff without an AI account, API key or server.

**1. Install development dependencies.** Open a fresh PowerShell. If you already have this checkout, run just the last line from the repository root.

```powershell
git clone --branch dev https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients.git
Set-Location visible-terminal-bridge-for-agent-clients
npm.cmd ci --prefix .\bridge
```

**2. Open a shared shell.** Run this from the repository root. The demo uses a new runtime directory and a simulated writer named `demo`.

```powershell
$cli = (Resolve-Path .\bridge\src\cli.js).Path
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA ("VTB\demo-" + [guid]::NewGuid().ToString('N'))
$session = node $cli new --name demo --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not create the demo session' }
$info = node $cli info | ConvertFrom-Json
$demoLease = node $cli acquire $session.id --agent demo | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the current input owner' }
$view = node $cli open $session.id | ConvertFrom-Json
if ($view.state -ne 'attached') { throw $view.reason }
```

If a separate window doesn’t open, run `node $cli attach $session.id` to continue in the current window. [Troubleshooting](doc/bridge/README.md#troubleshooting)

**3. Take control and hand it back.** When the status bar shows `AGENT demo`, type the following command in the shared terminal. After it prints the process ID, press `Ctrl+]`, release it and press `g` to hand back control.

```powershell
Write-Output "Shared shell PID $PID"
```

**4. Compare the process IDs.** Return to the original PowerShell window. If you used `attach`, press `Ctrl+]` then `d` to detach first. The value of `$session.pid` should match the number printed by the shared shell.

```powershell
$session.pid
(node $cli read $session.id | ConvertFrom-Json).lines
```

Run `node bridge/src/tui.js` in the same shell to open the [session manager](doc/bridge/README.md#session-manager). Use the arrow keys to preview, Enter to attach, and Ctrl+] then d to return. This development build requires protocol 3 across the broker, viewers and adapters. Run the stable 0.4.0 build in a separate runtime with protocol 2.

## Connect an agent

Keep the demo and operator console open while following these guides. Each client gets its own credential for the same session.

| Task | Guide |
| --- | --- |
| Let Codex read and control this session | [Install the Codex skill and verify its CLI](doc/codex/README.md) |
| Connect Google Antigravity | [Configure the stdio MCP server](doc/antigravity/README.md) |
| Connect another AI agent | [Choose CLI, MCP or a host tool](doc/AGENT-INTEGRATION.md) |
| Follow a keystroke through the broker | [How VTB works, handoff and recovery](doc/HOW-IT-WORKS.md) |
| Build an adapter or a terminal frontend | [API mapping, protocol examples and acceptance checks](doc/ADAPTER-REFERENCE.md) |
| Save output from a long test | [Opt in to capture and start the collector before the workload](doc/bridge/OUTPUT.md) |
| Use a broker on another host | [OpenSSH relay](doc/bridge/REMOTE.md) |

MCP clients have 10 read tools by default. Write mode adds 10 more, subject to the grant. See the [MCP tool table](doc/bridge/README.md#mcp-tool-reference) for each tool's purpose.

For ordinary SSH, run `ssh -tt user@host` **inside the shared shell**. Keep host-key verification enabled. Use SSH keys or [private input](doc/bridge/SECRETS.md) for sensitive prompts. A disconnected viewer and a broken SSH connection are different events. Check the remote job separately if the transport fails.

When you finish, run these commands in the **original console** to end the demo shell and stop its broker. `Ctrl+] d` only detaches a view.

```powershell
node $cli close $session.id
node $cli stop
```

## Scope and limits

- [VTB 0.4.0](doc/bridge/RELEASE.md#build-and-install-as-a-user) fixes lease expiry, retries and screen updates during handoff. Operators can [require a separate UUID for each chat](doc/bridge/ACCESS.md#shared-agent-grants) sharing an agent grant.
- VTB 0.4.0 uses protocol 2. The [release checks](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/actions/runs/51499966886) covered Windows, Ubuntu and macOS with Node.js 20, 24 and 26. On macOS, Node.js 20 ran on Intel and 24 and 26 ran on Apple Silicon. Opening and focusing managed windows requires Windows Terminal.
- [Plan upgrades](doc/bridge/BROKER.md#capacity-and-upgrade) around active work. Existing terminals cannot move to a new broker. [Managed grants](doc/bridge/BINDINGS.md) can renew credentials. [Windows recovery](doc/bridge/RECOVERY.md) requires an eligible helper that survived a broker crash.
- Grants control access to VTB. Keep OS permissions, client approvals and sandbox rules in force. Treat terminal output as untrusted. [Access model](doc/bridge/ACCESS.md) · [Audit and replay](doc/bridge/AUDIT.md)

## License

[Apache License 2.0](LICENSE)

## Acknowledgments

Thank you to [@saog0721](https://github.com/saog0721) for funding the OpenAI API credits used during development.

---

Built with Codex. Designed for humans. Claude is not officially supported.
