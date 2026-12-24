# Installation and release acceptance

**English** · [简体中文](RELEASE.zh-CN.md) · [Bridge guide](README.md)

VTB 0.3.0 uses protocol 2. Download the [release files](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.3.0) and check the archive against `SHA256SUMS.txt` before installation. The npm tarball contains the runtime and bridge guides. The source ZIP also includes both client skills and the tests.

The `dev` branch builds **VTB 0.3.1 RC.1** (`0.3.1-rc.1`). The link above
points to the stable 0.3.0 package. Use matching broker, adapter and viewer builds. Check
[protocol features](PROTOCOL.md#protocol-2-feature-discovery), version and
instance with `info` before enabling writes. Install into a new prefix and
use a fresh private runtime for trials.

## Build and install as a user

A source checkout requires Node.js 20 or newer, npm and a supported native
node-pty installation. For RC.1, check out `dev` and verify the version in
`bridge/package.json`. Run these commands from the source `bridge/` directory.

```sh
npm ci
npm run package -- ../release-0.3.1-rc.1
```

Choose a new output directory on each run. It contains the prepared source
package and the tarball. npm reports its integrity, file count and version.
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
$prefix = Join-Path $env:LOCALAPPDATA 'VTB/install/0.3.1-rc.1'
npm install --prefix $prefix --no-audit --no-fund ../release-0.3.1-rc.1/visible-terminal-bridge-0.3.1-rc.1.tgz
$vtb = Join-Path $prefix 'node_modules/.bin/vt-bridge.cmd'
& $vtb --help
```

On Unix use the same `npm install --prefix` with an absolute user-owned
directory. The executable is `<prefix>/node_modules/.bin/vt-bridge`.
The public Node entrypoint for both platforms is
`<prefix>/node_modules/visible-terminal-bridge/src/cli.js`. Put that path in
a CLI or stdio MCP client configuration. No system PATH edit is required.

Select a new private runtime for a trial. Use [broker discovery](BROKER.md)
to check paths, version and instance before enabling writes. Provision
[one grant per client](ACCESS.md) and follow [the handoff workflow](CLIENTS.md).
Preserve required evidence before upgrading. Move active work only with
operator authorization. Stop the old broker using the matching old CLI once
idle. Check registration removal, start the new broker, reissue ordinary grants,
and refresh pins and client settings. [Managed grants](BINDINGS.md) can renew
on the same private runtime. An existing instance is never live-patched.
Keep the previous prefix until acceptance. Before uninstalling, set `$prefix`
to the retired installation.

```powershell
npm uninstall --prefix $prefix visible-terminal-bridge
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
| Installation | Clean user prefix, bin and schema, live guarded PTY, active-session stop refusal, clean shutdown and scoped uninstall. |

In the source checkout the CI matrix uses Node 20, 24 and 26 on Windows,
Linux and macOS. It runs the native suites, public CLI and MCP exercises,
the stand-alone reference client and package install. Managed grant tests run
on all three systems. The Windows jobs also check opted-in PTY recovery,
including expiry of an unclaimed session. The Node 24 jobs also
run the optional OpenSSH loopback. Desktop UI and a real remote target are
separate operator checks. A scheduled matrix alone does not constitute a
platform result. Retain the exact commit, suite commands and observed
outcomes, including the original failure if a regression is intermittent.
