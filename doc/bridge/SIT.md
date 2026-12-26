# SSH and serial consoles for system integration testing

**English** · [简体中文](SIT.zh-CN.md) · [Bridge guide](README.md) · [Session manager](README.md#session-manager)

For a reboot test, keep two VTB sessions open. Use one for SSH to the system under test and the other for a UART or BMC Serial over LAN (SOL) console. When the OS goes down, the second session can still show firmware messages if the board and console path stay powered and configured.

Each session has its own process, screen, input owner and optional log. **Two windows on one session share a connection. Two independent connections need two sessions.**

| What you need | Program in the shared terminal | What to check first |
| --- | --- | --- |
| OS commands and test scripts | OpenSSH client | Host key, machine identity and current workload |
| Board bring-up, firmware and UART logs | A command-line serial client such as pySerial miniterm | Adapter identity, port, line settings and board wiring |
| Boot or BIOS output through a management controller | A SOL client such as ipmitool | BMC identity, console redirection and whether someone else is using SOL |

VTB shares the running client. The client handles transport, authentication and device settings. A graphical console without a terminal interface cannot be attached this way.

## Set up the operator console

Use the PowerShell from the [Windows demo](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/main/README.md#try-it-on-windows-11) before cleanup. Keep `$cli` and `$env:VTB_RUNTIME_DIR` in that window. The examples use separate sessions. Pick the sections you need. The [loopback exercise](#try-a-loopback-without-a-board) works without network or serial hardware.

Run VTB management commands in the **operator console**. Type SSH, serial and SOL commands in the **shared terminal**. A new session needs its own access grant or an existing grant that covers it. [Scope a grant](ACCESS.md)

## SSH to a test host

In the operator console, create a shell with a descriptive label. On Windows, `--attach` also requests a window.

```powershell
$dut = node $cli new --name dut-ssh --target dut-lab --remote-task "OS checks" --attach --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the session list before retrying' }
if ($dut.attachError) { $dut.attachError }
```

If the shell started but the window failed, use `node $cli attach $dut.id` in an interactive terminal. Keep the ID for later. The labels in `D` (Details) record what you declared at creation. Verify the live host after each connection.

In that shared shell, substitute the authorized account and host.

```sh
ssh -tt tester@dut.example.org
```

[OpenSSH `-tt`](https://man.openbsd.org/ssh.1#t) requests an interactive terminal. Check the host key, then compare the host identity with the test plan before running anything. For a password prompt, use [private input](SECRETS.md). A normal SSH connection inside a local shell needs no VTB installation on the test host. A [remote VTB broker](REMOTE.md) is a separate setup.

To add a second Windows Terminal view for observation, run this in the original console.

```powershell
node $cli open $dut.id --read-only
```

The observer cannot type or resize the shared PTY. Closing that view leaves SSH running. After an actual SSH disconnect, recheck the remote process or result file before repeating a test.

## Serial console

Use an existing command-line client on the computer that has the serial adapter. With Python and [pySerial](https://pyserial.readthedocs.io/en/latest/tools.html#module-serial.tools.miniterm) installed, the following exercises use miniterm. pySerial is optional and installed separately from VTB.

### Try a loopback without a board

Run this block in the operator PowerShell. The [`loop://` handler](https://pyserial.readthedocs.io/en/latest/url_handlers.html#loop) returns transmitted data to the same process. It never opens a physical port.

```powershell
$python = python -c "import sys, serial.tools.miniterm; print(sys.executable)"
if ($LASTEXITCODE -or -not $python) { throw 'Use a Python environment with pySerial installed' }
$loop = node $cli new --name uart-loop --no-attach --capture-output --program $python -- -m serial.tools.miniterm loop:// 115200 | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not start miniterm' }
node $cli attach $loop.id
```

1. When miniterm prints `Quit: Ctrl+]`, type `VTB_LOOP_OK` and press Enter. Look for the returned text.
2. Press `Ctrl+]` **twice**, releasing it between presses. VTB consumes the first as its shortcut prefix and sends one literal `Ctrl+]` to miniterm. If the final screen stays open, press `q`. A single `Ctrl+] d` would detach the viewer and leave miniterm running.
3. Back in the operator console, export the retained output to a new file. Expect `status` to be `exited`, `exitCode` to be `0` and the last command to print `True`.

```powershell
$file = Join-Path $env:VTB_RUNTIME_DIR "loop-$($loop.id).vt"
node $cli output $loop.id --save $file
Select-String -LiteralPath $file -Pattern 'VTB_LOOP_OK' -SimpleMatch -Quiet
```

This checks the PTY, serial client, loopback and local export. A physical test still needs the actual adapter, cable and device.

### Connect a board

In a fresh shared shell on the adapter host, identify the port using its device details.

```powershell
python -m serial.tools.list_ports -v
```

Confirm the wiring and the expected baud rate, data bits, parity, stop bits and flow control. [Opening a serial port can change RTS or DTR](https://pyserial.readthedocs.io/en/latest/pyserial_api.html#serial.Serial.open), which can reset some boards. Check the board design first. The following example assumes `COM5` at 115200, 8N1 with no flow control. Substitute your verified settings. On Linux the port might be `/dev/ttyUSB0`.

```powershell
python -m serial.tools.miniterm COM5 115200
```

Keep a single client connected to the port. Use another VTB view to share it. Watch without typing during boot. A key can stop an automatic boot sequence. To release the port, exit the serial client and check that it returned to the shell.

## BMC Serial over LAN

Open a separate, uncaptured shared shell on a host with [ipmitool](https://github.com/ipmitool/ipmitool/blob/master/doc/ipmitool.1.in) and access to the management network. Check that the BMC and firmware support SOL for the intended host, that console redirection is enabled and the session is free. Use your approved BMC host and account.

```sh
ipmitool -I lanplus -H bmc.example.org -U operator -a sol activate
```

`-a` prompts for the password. Press `Ctrl+] p`, wait for `PRIVATE` and check that echo is off before typing. Resume sharing only after sensitive content has cleared from the screen and history. If the viewer reports `PRIVATE_RESIDUE`, keep the session private. [Private mode and its limits](SECRETS.md)

With ipmitool's default escapes, `~?` at the start of a line shows help and `~.` ends SOL. An outer SSH client may intercept the same sequence. Check which layer will receive it. To leave the connection in place, use `Ctrl+] d` to detach VTB. Avoid sending an extra Enter to a firmware prompt just to reach a new line.

## Record a boot log

For a **nonsecret** console, start a new session with output capture enabled. Start the collector in the operator console before the workload. Wait for the new file to appear, then start the console client in the shared window. This example uses a different session from the password-based SOL example.

```powershell
$console = node $cli new --name boot-log --attach --capture-output --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the session list before retrying' }
if ($console.attachError) { throw "Session $($console.id) is running. Open its view before collecting." }
$path = Join-Path $env:LOCALAPPDATA "VTB\boot-$($console.id).vt"
node $cli output $console.id --save $path --follow
```

Exit the console client, then exit its enclosing PowerShell to finish the export. Ctrl+C in the collector console stops only the export and can leave a partial file. Check the receipt, exit status, expected start and end markers, and any `OUTPUT_GAP` before using the file as evidence.

- The buffer holds the latest 16 MiB of merged PTY output. It can include terminal controls and echoes. Keep the original device log or a separate serial trace if exact UART bytes or timing matter.
- [Foreground command receipts](CLIENTS.md#command-receipts-and-guided-replies) apply to supported shell commands. For firmware menus and SOL, use the screen and the [continuous output log](OUTPUT.md). A terminal exit code alone cannot tell you whether the hardware passed.
- Use `Ctrl+] g` to hand back an idle prompt. If a person has left a line unfinished, inspect it before sending anything. Leave guided replies off for prompts where a wrong choice could change hardware state.

Save evidence outside the runtime before forgetting sessions or stopping the broker. Run `node $cli list --status active` and confirm the target IDs before ending any remaining test shells. [Closing views and sessions](README.md#windows-and-sessions)
