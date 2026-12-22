# PTY behavior and platform checks

One session gets one node-pty 1.1.0 terminal. The broker chooses the program,
absolute working directory, argv, child-only environment and initial grid.
The reported PID belongs to the shell or program. The broker retains the
only xterm parser, screen, control state and session registry. Terminal
replies go back as device input. They never take a lease.

Windows uses the bundled ConPTY DLL on builds supported by node-pty
(18309 or newer). Falling back to numeric console PID termination is unsafe.
An older build advertises a null backend and rejects creation. In tests,
normal program exits left one conout worker per PTY. Even releasing that
worker and input socket left two native handles per exit. A broker child
therefore hosts each Windows PTY. This costs one Node process per live PTY.
Only inherited pipes reach it. Its control channel carries start parameters
and ordered operations. It has no public endpoint or reconnect path. Loss of
the broker channel requests closure by ConPTY handle. Process teardown
reclaims resources even on failed starts and normal exits.

Unix uses node-pty directly and requests its default SIGHUP on close.
A program can ignore the signal. A failed exec after fork can produce an
immediate nonzero exit. A synchronous creation error returns SPAWN_FAILED.
Neither a shell prompt nor successful command execution is implied by create.

Output flows in order through the Windows data pipe or the Unix PTY into
the per-session xterm queue. Pipe drain and high/low watermarks (1 MiB and
256 KiB of pending UTF-8, plus in-flight chunks) throttle producers. Drain
continues during close. A resize updates xterm only after native acceptance.
Writes confirm acceptance by node-pty. Native or application buffering may
still delay or lose data. A local exit records the code and optional signal
reported by node-pty after draining delivered output. An abnormal helper
end without exit evidence leaves a lost session. Killing a process or losing
the owner can truncate output upstream. No local result proves SSH state,
remote task success or safe replay.

## Reproduce on each native host

From `bridge/` use Node >=20, `npm ci` under the host's approved native build
policy, a private temporary directory and a profile permitted to run PTYs.
Each test creates its own runtime. No remote device is needed.

| Platform | Additional requirements | Commands | Development coverage |
| --- | --- | --- | --- |
| Windows | ConPTY DLL, Windows PowerShell and CMD, Windows Terminal for desktop tests | `npm run test:pty`, `npm run test:access`, `npm run test:windows` | Windows 11, native x64 |
| Linux | /bin/sh, devpts, Unix sockets, usable native node-pty build | `npm run test:pty`, `npm run test:access`, `npm test` | BLOCKED pending a Linux host |
| macOS | /bin/sh, executable spawn-helper, Unix sockets, native node-pty build | `npm run test:pty`, `npm run test:access`, `npm test` | BLOCKED pending a macOS host |

Check shell cwd and env, child-reported dimensions and PID, alternate screen,
arrow and Ctrl+C, continuous output, ordered tail, nonzero exit, isolated
close, failed launches and rapid exits. Windows also checks helper cleanup
and process handle counts. Access tests cover OS-specific IPC permissions.
Record OS, Node and node-pty versions separately for each actual host.
