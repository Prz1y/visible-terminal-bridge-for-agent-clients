# Visible Terminal Bridge (VTB)

**English** · [简体中文](doc/README.zh-CN.md) · [Quick start](#try-it-on-windows-11) · [SSH and serial consoles](doc/bridge/SIT.md) · [Connect an agent](#connect-an-agent) · [All guides](doc/INDEX.md)

**VTB lets you and an AI agent take turns in the same live terminal.** Watch a command run, take the keyboard when the program needs a decision, then hand it back. Both of you see the result in the same shell, with its working directory and SSH connection intact.

For **system integration testing (SIT)** and hardware development, VTB can serve as a shared SSH and serial terminal. When a server reboots and SSH drops, a separate serial console can still show the boot sequence from firmware to kernel. Scroll back to check a POST message while the agent watches for the next one.

![VTB session manager on Windows Terminal. Codex controls lab-output while build is available. Details show the selected session, process and task.](doc/images/session-manager.png)

*The local operator started `lab-output`. Codex now has the keyboard. Guided prompts, shown here, are off by default.*

## Where it fits

| Work | How to use VTB |
| --- | --- |
| [SSH and server validation](doc/bridge/SIT.md#ssh-to-a-test-host) | Run `ssh` in a shared shell. Take over at an interactive prompt, then let the agent continue in the same login. |
| [Hardware development, serial debugging and testing](doc/bridge/SIT.md#serial-console) | Share a command-line serial client connected to a UART or USB adapter. Follow firmware messages, kernel boot and device tests together. The client owns the port and its settings. |
| [BMC Serial over LAN](doc/bridge/SIT.md#bmc-serial-over-lan) | Keep the BMC console in a separate session from the host OS. Follow a reboot through POST and save the terminal output locally. |
| [Everyday terminal work](doc/bridge/README.md#session-manager) | Switch between builds, shells and full-screen tools. Open a read-only view for a second person without changing the shared terminal size. |

A local **broker** owns one pseudoterminal per session. Closing a viewer leaves that session running while the broker and program are alive. If SSH itself disconnects, check the remote job separately.

## Try it on Windows 11

This page follows **`dev` · 0.5.0-dev.0 · Protocol 3**. For **0.4.0 · Protocol 2**, use the [stable download](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.4.0) and [its matching guide](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/v0.4.0/README.md). Keep the two runtimes separate.

Open a fresh PowerShell with Git, Node.js 20 or later, npm and Windows Terminal available. Use a shell without an agent credential or remote VTB profile loaded. This demo runs locally with a simulated agent named `demo`. You can try it without an AI account or test hardware.

**1. Get the development build.** If you already have the `dev` checkout, run the last line from its root.

```powershell
git clone --branch dev https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients.git
Set-Location visible-terminal-bridge-for-agent-clients
npm.cmd ci --prefix .\bridge
```

**2. Start a shared shell.** Keep the original PowerShell open. The commands create an isolated runtime and open a second window. If the window cannot open, the current terminal becomes the viewer.

```powershell
$cli = (Resolve-Path .\bridge\src\cli.js).Path
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA ("VTB\demo-" + [guid]::NewGuid().ToString('N'))
$session = node $cli new --name demo --no-attach --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not create the demo session' }
$info = node $cli info | ConvertFrom-Json
$demoLease = node $cli acquire $session.id --agent demo | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the current input owner' }
$view = node $cli open $session.id | ConvertFrom-Json
if ($view.state -ne 'attached') { node $cli attach $session.id }
```

**3. Take the keyboard.** The shared terminal shows `AGENT demo` for up to five minutes, then `AVAILABLE`. Press `Ctrl+]`, release it, then press `t`. When the bar says `YOU`, run this command.

```powershell
Write-Output "Shared shell PID $PID"
```

Press `Ctrl+]` then `g`. The bar changes to `AVAILABLE`. If you are in the original window, press `Ctrl+]` then `d` to return to PowerShell.

**4. Check that it is the same shell.** In the original PowerShell, compare the process ID with the line you just printed.

```powershell
$session.pid
(node $cli read $session.id | ConvertFrom-Json).lines
```

Run `node .\bridge\src\tui.js` here to browse the sessions. Use the arrow keys to preview, `Enter` to attach, `Ctrl+] d` to return and `Q` to quit the manager. [Session manager shortcuts](doc/bridge/README.md#session-manager) · [Linux and macOS](doc/bridge/README.md#unix-quick-start)

## Who can type?

| Status bar | What you can do |
| --- | --- |
| ![AGENT codex](doc/images/20261224103652.png) | The named agent controls input. By default your first keystroke takes control **and reaches the program**. Use `Ctrl+] t` to take over without sending a key. |
| ![YOU](doc/images/20261224103600.png) | This window controls input. Finish or clear any partial line before `Ctrl+] g`. The agent must request control and inspect the screen again. |
| ![AVAILABLE](doc/images/20261224103607.png) | You can type immediately. An agent must request a lease. |
| ![History, three lines back](doc/images/20261224104658.png) | You can scroll back while the agent works. `Esc` returns to live output. `Ctrl+] c` freezes the view for selection and copying. |

At a boot menu, one stray key can interrupt startup. You can [require explicit takeover](doc/bridge/VIEWER.md#automatic-takeover) during agent control. A [read-only view](doc/bridge/VIEWER.md#identity-and-size) is a good choice for watching a test.

## Connect an agent

Keep the demo running and choose [Codex](doc/codex/README.md), [Google Antigravity](doc/antigravity/README.md) or [another CLI or MCP client](doc/AGENT-INTEGRATION.md). Give each client a [scoped grant](doc/bridge/ACCESS.md). Host approvals and sandbox restrictions still apply.

- For a short command, request a [completion receipt](doc/bridge/CLIENTS.md#command-receipts-and-guided-replies) with separate output previews where supported.
- For a long run, [start a local collector](doc/bridge/OUTPUT.md#drain-a-long-stream-locally) before the test. Keep secrets out of captured output. [Private input](doc/bridge/SECRETS.md) is available for sensitive prompts.
- For an integration, see [how VTB works](doc/HOW-IT-WORKS.md), the [adapter reference](doc/ADAPTER-REFERENCE.md) and [Protocol 3](doc/bridge/PROTOCOL.md).

**When you finish the demo**, run these commands in the original PowerShell. Closing the session ends its shell. Detach with `Ctrl+] d` instead if you need it later.

```powershell
node $cli close $session.id
node $cli stop
```

## License

[Apache License 2.0](LICENSE)

## Acknowledgments

Thank you to [@saog0721](https://github.com/saog0721) for funding the OpenAI API credits used during development and contributing improvements to VTB.

---

Built with Codex. Designed for humans. Claude is not officially supported.
