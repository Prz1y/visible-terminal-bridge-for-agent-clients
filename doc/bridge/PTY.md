# PTY behavior and platform checks

**English** · [简体中文](PTY.zh-CN.md) · [Bridge guide](README.md)

One session gets one node-pty 1.1.0 terminal. The broker starts the requested
program with its resolved absolute working directory, argv, child-only
environment and initial grid. The reported PID belongs to that shell or
program on the broker host. All views of the session use the broker's
shared xterm parser, screen, control state and session registry. Terminal
replies go back as device input. They never take a lease.

Windows uses the bundled ConPTY DLL on builds supported by node-pty
(18309 or newer). Falling back to numeric console PID termination is unsafe.
An older build advertises a null backend and rejects creation. In tests,
normal program exits left one conout worker per PTY. Even releasing that
worker and input socket left two native handles per exit. A broker child
therefore hosts each Windows PTY. This costs one Node process per live PTY.
Normally only inherited pipes reach it. Its control channel carries start
parameters and ordered operations. A lost broker channel closes the ConPTY
by handle unless bounded [Windows recovery](RECOVERY.md) was explicitly
enabled and owner death is confirmed. The helper resumes draining
when its owner is gone and waits for native exit after requesting closure.
This gives node-pty time to execute a close deferred until first terminal
output. The helper bounds the exit-notification wait to six seconds.
A synchronous native hang can still prevent that wait from completing.
Owner-loss cleanup without exit evidence leaves the process outcome unknown. Process teardown reclaims resources even on failed
starts and normal exits.

Unix uses node-pty directly and requests its default SIGHUP on close.
A program can ignore the signal. A failed exec after fork can produce an
immediate nonzero exit. A synchronous creation error returns SPAWN_FAILED.
Neither a shell prompt nor successful command execution is implied by create.

Output flows in order through the Windows data pipe or the Unix PTY into
the per-session xterm queue. Pipe drain and high/low watermarks (1 MiB and
256 KiB of pending UTF-8, plus in-flight chunks) throttle producers. Drain
continues during close. A resize updates xterm only after native acceptance.
Writes confirm acceptance by node-pty. Native or application buffering may
still delay or lose data. On Windows the broker correlates each helper
acknowledgement with its operation. Loss of the helper's control channel
settles outstanding operations with an unconfirmed result. Final output
continues to drain. An explicit startup failure returns SPAWN_FAILED.
Control loss before the program PID is acknowledged returns STATE_UNKNOWN.

On notification from node-pty, the broker drains delivered output before
publishing an ended session and its original exit code and optional signal. An abnormal
helper end without exit evidence leaves a lost session with `exit: null`.
Killing a process or losing the owner can truncate output upstream. The
CLI or MCP close receipt includes `closeRequested: true` for this request.
For a retained session, inspect the original native exit and status.
With `--hold-on-exit onError`, an automatic view can stay open on a nonzero
exit code, nonzero signal or lost session. Unix signal 0 is treated as a
normal exit for this retention rule. See [view behavior](VIEWER.md).

## Connections inside a PTY

VTB shares terminal input and output from the program started on the broker
host. Different devices and transports get their own session when they
need independent connections.

- OpenSSH can run directly or in a local shell. With the broker on the
  workstation, its PID belongs to that OpenSSH client or the shell that
  started it. Host authentication, shell state and remote command results
  belong to the SSH connection and test host.
- To use a serial console (UART), run a compatible command-line serial
  client. It opens the port and configures speed, parity, data bits, stop
  bits and flow control. For BMC Serial over LAN (SOL), use a compatible
  program such as `ipmitool` to perform its management-network connection.
  VTB has a PTY interface. Serial ports and BMC sessions are opened by
  these external clients. Graphical applications require their own
  console-sharing facilities.
- To connect an agent to a broker on another machine, use the
  [delegated VTB relay](REMOTE.md). The remote broker then owns the PTY.

The PTY presents a merged UTF-8 terminal stream which may include control
codes and echoes. Use [output capture](OUTPUT.md) for saved PTY output, or
the local adapter's [separate command logs](CLIENTS.md#command-receipts-and-guided-replies)
for supported nonsecret foreground shell commands. A binary serial trace
requires capture at the serial program or source instrumentation.

For a [SIT run](SIT.md), a viewer loss leaves the live broker and its PTY
running. A stopped local SSH or SOL client ends its own session or returns
to the enclosing shell. An external transport may fail while the shell
itself remains live. A PTY exit receipt, screen marker or successful input
submission confirms only the corresponding local event. Check connectivity,
machine identity and the actual test result independently before repeating
input or declaring a test complete.

## macOS launch helper

The [node-pty 1.1.0 npm archive](https://registry.npmjs.org/node-pty/-/node-pty-1.1.0.tgz)
ships both Darwin `spawn-helper` files with mode `0644`
([upstream issue #850](https://github.com/microsoft/node-pty/issues/850)).
The [native loader](https://github.com/microsoft/node-pty/blob/v1.1.0/src/utils.ts#L12-L24)
prefers a local build over a prebuild. [UnixTerminal](https://github.com/microsoft/node-pty/blob/v1.1.0/src/unixTerminal.ts#L15-L20)
selects the helper beside that addon. On macOS,
[`posix_spawn`](https://github.com/microsoft/node-pty/blob/v1.1.0/src/unix/pty.cc#L775)
must execute the helper before the requested program can start.

On PTY creation, the broker checks execute access only for the loaded
1.1.0 Darwin prebuild. If access is denied, it can add owner execute
permission (`u+x`) to the installed helper. The file must be a regular,
single-link file owned by the broker user, with mode `0644`, `0640` or
`0600` and the exact size and SHA-256 of the archive's helper for that
architecture. The broker opens it without following the final symlink,
checks and updates the same file descriptor, then rechecks execute access.
An executable helper or a source build needs no changes.

If the helper remains unavailable, creation returns `SPAWN_FAILED` with
a helper-specific message. For a shared or read-only installation, provide
an executable helper through an approved native build. The broker does
not elevate privileges or change signing or mount policy.

## Reproduce on each native host

From `bridge/` use Node >=20, `npm ci` under the host's approved native build
policy, a private temporary directory and a profile permitted to run PTYs.
Each test creates its own runtime. No remote device is needed.

| Platform | Additional requirements | Commands | Validation |
| --- | --- | --- | --- |
| Windows | ConPTY DLL, Windows PowerShell and CMD, Windows Terminal for desktop tests | `npm run test:pty`, `npm run test:access`, `npm run test:windows` | Windows CI covers ConPTY. Run the desktop suite separately on Windows 11. |
| Linux | /bin/sh, devpts, Unix sockets, usable native node-pty build | `npm run test:pty`, `npm run test:access`, `npm test` | Ubuntu CI with Node 20, 24 and 26 |
| macOS | /bin/sh, Unix sockets, node-pty with an executable or repairable helper | `npm run test:protocol`, `npm run test:pty`, `npm run test:access`, `npm test` | Intel on Node 20 and ARM64 on Node 24 and 26 in the [pre-release CI run for 968767c](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/actions/runs/51945771551). |

Check shell cwd and env, child-reported dimensions and PID, alternate screen,
arrow and Ctrl+C, continuous output, ordered tail, nonzero exit, isolated
close, failed launches and rapid exits. Windows also checks helper cleanup
and process handle counts. Access tests cover OS-specific IPC permissions.
The [OpenSSH loopback fixture](REMOTE.md#reproduce) also exercises the encrypted
relay, and supports SSH Bash command logging where Bash 5 and SFTP are
available. Record OS, Node and node-pty versions separately for each host.
Physical serial and BMC SOL acceptance requires the applicable device and
external client.
