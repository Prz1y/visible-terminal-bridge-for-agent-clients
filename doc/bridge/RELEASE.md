# Installation and release acceptance

**English** · [简体中文](RELEASE.zh-CN.md) · [Bridge guide](README.md)

Build **VTB 0.5.0 (Protocol 3)** from `main`. The same package includes the broker, command-line tools, session manager and MCP adapter.

For a first look, you can [run directly from the source checkout](README.md#start-here). Building a tarball is useful when you want a separate installation with offline manuals.

Use matching broker, adapter and viewer builds. Check
[protocol features](PROTOCOL.md#protocol-3-feature-discovery), version and
instance with `info` before enabling writes. Install into a new prefix and
use a fresh private runtime for trials.

## Upgrading to 0.5.0

Protocol 2 is retired. The broker, viewers, CLI, MCP adapter and remote relay must all support Protocol 3. A client limited to Protocol 2 gets `UNSUPPORTED_VERSION`. An existing PTY cannot move between brokers.

1. Save the logs you need and finish active sessions using their original clients. If you need to try the new version in parallel, give it a separate installation prefix and runtime.
2. Once the old broker is idle, stop it with its matching CLI. Update every client path, including any SSH relay command.
3. Start the new broker. Check `info` for `version: "0.5.0"`, `protocol: 3` and the expected runtime. Refresh ordinary grants and any instance pins before enabling input. [Broker upgrade checklist](BROKER.md#capacity-and-upgrade)

## Build and install as a user

A source checkout requires Node.js 20 or newer, npm and a supported native
node-pty installation. Check out the `main` branch and verify the version in
`bridge/package.json`. Run these commands from the source `bridge/` directory.

```sh
npm ci
npm run package -- ../release-0.5.0
```

Choose a new output directory on each run. It contains the prepared source
package and the tarball. The build prints its integrity, file count and version.
The archive includes a dependency shrinkwrap, license, runtime source,
public JSON Schema, reference client and protocol guides. In a checkout,
the manuals live in `doc/bridge/`. The packaging script copies them to
the installed package root. Keep `doc/` beside `bridge/` when building
from source. Test fixtures,
working runtime files and developer dependencies are outside the archive.
Publishing is a separate operator action.

To install the tarball in a fresh user-owned prefix, replace the paths and
version in this PowerShell example. Use a dedicated directory per version.

```powershell
$prefix = Join-Path $env:LOCALAPPDATA 'VTB\install\0.5.0'
npm.cmd install --prefix $prefix --no-audit --no-fund ..\release-0.5.0\visible-terminal-bridge-0.5.0.tgz
if ($LASTEXITCODE) { throw 'Package installation failed' }
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA ("VTB\trial-" + [guid]::NewGuid().ToString('N'))
$vtb = Join-Path $prefix 'node_modules\.bin\vt-bridge.cmd'
$tui = Join-Path $prefix 'node_modules\.bin\vtbtui.cmd'
& $vtb info
& $tui --help
```

Before the first launch, `info` can report an offline broker. Verify the package version and the fresh runtime path. Run `& $vtb start`, then `& $tui` in the same PowerShell. The [session manager](README.md#session-manager) uses that runtime. Exit it with `Q` and stop the idle trial broker with `& $vtb stop`. The installed guide directory is `node_modules/visible-terminal-bridge/` under the prefix, including [SIT.md](SIT.md) and its Chinese translation.

On Unix use the same `npm install --prefix` with an absolute user-owned
directory. The executable is `<prefix>/node_modules/.bin/vt-bridge` and the session manager is `<prefix>/node_modules/.bin/vtbtui`.
The public Node entrypoint for both platforms is
`<prefix>/node_modules/visible-terminal-bridge/src/cli.js`. Put that path in
a CLI or stdio MCP client configuration. No system PATH edit is required.

Select a new private runtime for a trial. Use [broker discovery](BROKER.md)
to check paths, version and instance before enabling writes. Provision
[one grant per client](ACCESS.md) and follow [the handoff workflow](CLIENTS.md).
[Managed grants](BINDINGS.md) can renew
on the same private runtime. An existing instance is never live-patched.
Keep the previous prefix until acceptance. Before uninstalling, set `$prefix`
to the retired installation.

```powershell
npm.cmd uninstall --prefix $prefix visible-terminal-bridge
```

## Independent reference client

`examples/client.mjs` is a Node standard-library example. Copy it outside
the checkout. It communicates through the documented stdio relay and
[protocol](PROTOCOL.md), with no imports from the implementation.
For a local client set `VTB_CLI_PATH` to the installed public Node entrypoint,
`VTB_RUNTIME_DIR` to the selected directory and `VTB_CREDENTIAL_FILE` to its
assigned delegated file. For SSH select a trusted [remote endpoint](REMOTE.md)
instead. Use an observer with read permission for the first three commands.

```sh
node examples/client.mjs list
node examples/client.mjs screen SESSION_UUID
node examples/client.mjs watch SESSION_UUID
node examples/client.mjs audit SESSION_UUID
node examples/client.mjs recording SESSION_UUID
```

The watch command prints an initial snapshot and the next updated screen
or privacy boundary, then disconnects. It has a 35-second transport deadline.
Use a grant containing audit or recording permissions for the last two
commands. The example reads the first page. Inspect `more`, `next` and `gap`
before treating it as complete. For a controlled, disposable TUI, pin the
verified `VTB_BROKER_INSTANCE_ID` and select a grant with read, lease and input.
The example omits `conversationId`, so use a dedicated test grant without
`--require-conversation`. Then run `node examples/client.mjs key SESSION_UUID left`. It acquires, reads
the current revision, submits one named key, queries its receipt, and releases.

## Acceptance matrix

| Scope | Evidence required |
| --- | --- |
| Native Windows 11 | PowerShell and CMD, real ConPTY, broker failure and concurrent recovery, ACLs, grants, competing viewers and agents. Run the separate real desktop suite on a free interactive Windows Terminal desktop. |
| Linux and macOS | Real Unix PTY, shell, socket ownership and permissions, signal exit, stale socket recovery, attach and reconnect. Record each host separately. |
| CLI and MCP | Matching protocol schema export, the official stdio SDK, an independent client, grant isolation, timed leases and operations, private screens, read-only events and playback. |
| Remote | First run the optional SSH loopback test. Two-machine acceptance also needs authorized endpoint and source restrictions, interrupted transport, the same surviving target PTY, and a fresh read after human handoff. |
| Installation | Clean user prefix, both commands, paired guides, schema, guarded PTY, stop refusal during an active session, clean shutdown and scoped uninstall. |
| Hardware lab | [Serial loopback](SIT.md#try-a-loopback-without-a-board) checks the terminal client and log path. Record a physical UART, BMC SOL or multi-host run separately when the test plan requires it. |

In the source checkout the CI matrix uses Node 20, 24 and 26 on Windows,
Linux and macOS. It runs the native suites, public CLI and MCP exercises,
the stand-alone reference client and package install. Managed grant tests run
on all three systems. The Windows jobs also check opted-in PTY recovery,
including expiry of an unclaimed session. The Node 24 jobs also
run the optional OpenSSH loopback. Check individual skip messages. Bash capture requires Bash 5 or newer, including on macOS. Desktop UI and a real remote target are
separate operator checks. A scheduled matrix alone does not constitute a
platform result. Retain the exact commit, suite commands and observed
outcomes, including the original failure if a regression is intermittent.
