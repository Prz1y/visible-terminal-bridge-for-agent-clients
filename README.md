# Visible Terminal Bridge (VTB)

> **VTB 0.3.1 RC.1** is available on `dev`. It fixes lease expiry, retry handling, screen updates and handoff timing. Shared agent grants can now [require a conversation ID](docs/bridge/ACCESS.md#shared-agent-grants). [Build the release candidate](docs/bridge/RELEASE.md#build-and-install-as-a-user)
>
> **Stable release 0.3.0** adds per-conversation input control, managed grants and optional Windows session recovery. [What changed since RC.3](docs/DEV-AFTER-RC3.md) · [Upgrade guide](docs/bridge/RELEASE.md)

**English** · [简体中文](README.zh-CN.md) · [Download 0.3.0](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.3.0) · [Codex](docs/codex/README.md) · [Antigravity](docs/antigravity/README.md) · [CLI and MCP](docs/bridge/README.md) · [Documentation](docs/README.md)

**Watch an AI agent work in a real terminal, take the keyboard, and hand the same session back.** You can step into an SSH prompt, inspect a full-screen app, or correct a command without reconnecting. The shell keeps its working directory, variables and running processes.

A local process called the **broker** keeps the shell alive. A window is a **view** of that shell. Several clients can watch at once, and one agent at a time can hold permission to type, called a **lease**. Closing a view leaves the session running while the broker and shell are alive.

## Who can type?

Read the bottom row of the terminal. These examples come from Windows Terminal.

| What you see | What you can do |
| --- | --- |
| ![AGENT codex](docs/images/20261223111903.png) | Codex has the lease. Watch, or take over by typing. |
| ![AGENT antigravity](docs/images/20261223111905.png) | Antigravity has the lease. The name identifies the active client. |
| ![YOU](docs/images/20261223112246.png) | This window has control. Press `Ctrl+]`, release it, then press `g` to hand off. |
| ![AVAILABLE](docs/images/20261223111904.png) | Nobody owns input. You can type immediately. An agent must acquire a lease. |

**Typing takes over by default.** To avoid accidental takeovers while scrolling, set `VTB_AUTO_TAKEOVER=0` in the client that opens the view. While an agent has the lease, press `Ctrl+]` then `t` and wait for `YOU`. Blocked input is discarded. Idle terminals still accept the first key. [Takeover options](docs/bridge/VIEWER.md#automatic-takeover)

## Try it on Windows 11

You need Git, Node.js 20 or newer with npm, PowerShell and Windows Terminal (`wt.exe`). The demo runs locally without an AI account, API key or server. Prefer Node.js 24 or 26 for a new installation.

**1. Install from source.** In a fresh PowerShell window, run the following. Keep this window open as your operator console.

```powershell
git clone https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients.git
Set-Location visible-terminal-bridge-for-agent-clients
npm.cmd ci --prefix .\bridge
```

**2. Open a shared shell.** Stay at the repository root. This example uses a fresh runtime directory and names the simulated writer `demo`.

```powershell
$cli = (Resolve-Path .\bridge\src\cli.js).Path
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA ("VTB\demo-" + [guid]::NewGuid().ToString('N'))
$session = node $cli new --name demo --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not create the demo session' }
$info = node $cli info | ConvertFrom-Json
$view = node $cli open $session.id | ConvertFrom-Json
if ($view.state -ne 'attached') { throw $view.reason }
$demoLease = node $cli acquire $session.id --agent demo | ConvertFrom-Json
```

**3. Take over.** Wait for `AGENT demo` in the new window. Run the following command **in that window**, then press `Ctrl+]` followed by `g`.

```powershell
Write-Output "Shared shell PID $PID"
```

In the **original PowerShell**, read the screen. The number printed by the shared shell should match `$session.pid`. You just read the same process from a second client.

```powershell
$session.pid
(node $cli read $session.id | ConvertFrom-Json).lines
```

If no window opens, run `node $cli attach $session.id` in the operator console. After the demo press `Ctrl+]` then `d` to return to that console. [Troubleshooting](docs/bridge/README.md#troubleshooting)

## Connect an agent

Keep the demo and original operator console open for these guides. They use the same session and give each client a separate credential.

| I want to… | Start here |
| --- | --- |
| Let Codex read and control this session | [Install the Codex skill and verify its CLI](docs/codex/README.md) |
| Connect Google Antigravity | [Configure the stdio MCP server](docs/antigravity/README.md) |
| Connect another AI agent | [Choose CLI, MCP or a host tool](docs/AGENT-INTEGRATION.md) |
| Follow a keystroke through the broker | [How VTB works, handoff and recovery](docs/HOW-IT-WORKS.md) |
| Build an adapter or a terminal frontend | [API mapping, protocol examples and acceptance checks](docs/ADAPTER-REFERENCE.md) |
| Save output from a long test | [Opt in to capture and start the collector before the workload](docs/bridge/OUTPUT.md) |
| Use a broker on another host | [OpenSSH relay](docs/bridge/REMOTE.md) |

MCP clients have 10 read tools by default. Write mode adds 10 more, subject to the grant. See the [MCP tool table](docs/bridge/README.md#mcp-tool-reference) for each tool's purpose.

For ordinary SSH, run `ssh -tt user@host` **inside the shared shell**. Keep host-key verification enabled. Use SSH keys or [private input](docs/bridge/SECRETS.md) for sensitive prompts. A disconnected viewer and a broken SSH connection are different events. Check the remote job separately if the transport fails.

**Finish the demo** in the original console when you no longer need it. `Ctrl+] d` only detaches a view. The following commands end the demo shell and stop its broker.

```powershell
node $cli close $session.id
node $cli stop
```

## Scope and limits

- VTB 0.3.0 uses protocol 2. [Pre-release CI](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/actions/runs/51280882068) covered Windows, Ubuntu and macOS on Node 20, 24 and 26. [Node 20 on Apple Silicon](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/actions/runs/51287313190) also passed separately. Opening and focusing managed windows requires Windows Terminal.
- [Plan upgrades](docs/bridge/BROKER.md#capacity-and-upgrade) around active work. Existing terminals cannot move to a new broker. [Managed grants](docs/bridge/BINDINGS.md) can renew credentials. [Windows recovery](docs/bridge/RECOVERY.md) requires an eligible helper that survived a broker crash.
- Grants control access to VTB. Keep OS permissions, client approvals and sandbox rules in force. Treat terminal output as untrusted. [Access model](docs/bridge/ACCESS.md) · [Audit and replay](docs/bridge/AUDIT.md)

## License

[Apache License 2.0](LICENSE)

## Acknowledgments

Thank you to [@saog0721](https://github.com/saog0721) for funding the OpenAI API credits used during development.

---

Built with Codex. Designed for humans. Claude is not officially supported.
