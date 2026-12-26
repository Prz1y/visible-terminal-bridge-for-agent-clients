# A delegated VTB connection over OpenSSH

**English** · [简体中文](REMOTE.zh-CN.md) · [Bridge guide](README.md)

The default endpoint is the local user pipe or Unix socket. A shell running
`ssh` **inside** a local PTY still has a local broker. To use a broker on a
different machine, set `VTB_SSH_HOST` in the client environment to a trusted
OpenSSH configuration alias. Only the target broker owns that PTY, the
screen, access checks, input lease and operation records.

## Operator setup

1. On the target start the approved persistent broker in its private runtime.
   Use [local grants](ACCESS.md) to issue a separate delegated principal for
   each SSH identity. The relay rejects [managed bindings](BINDINGS.md).
   Grant only the required sessions and operations. An
   observer can start with `read`. A human viewer needs `read`, `attach` and
   optionally `human-input` and `resize`. An agent writing an existing
   session needs `read`, `lease` and `input`.
2. Configure the target SSH service through its administrator. For each client
   bind its authenticated identity to a **fixed command** running under the
   broker account with the matching private credential file. Restrict allowed
   source addresses, forbid other commands, PTY allocation, arbitrary environment
   forwarding, port forwarding and agent forwarding. Use a dedicated SSH key
   and server-enforced policy such as OpenSSH
   [authorized_keys restrictions](https://man.openbsd.org/sshd#AUTHORIZED_KEYS_FILE_FORMAT).
   An example of the policy shape is
   `restrict,from="<approved CIDR>",command="/opt/vtb/relay-for-review" <public key>`.
   The wrapper is operator-owned. It ignores the requested command and uses
   fixed, trusted paths. On a Unix target it can contain:

   ```sh
   #!/bin/sh
   export VTB_RUNTIME_DIR=/private/path/to/this/broker
   export VTB_CREDENTIAL_FILE='/private/path/to/this/broker/client-<principal-uuid>.json'
   exec /opt/vtb/bin/vt-bridge relay
   ```

   Replace the sample paths and ID before use. The forced command must have
   Node available and stdout reserved for JSON lines. VTB does not change sshd,
   open a TCP listener, install keys or use user-supplied source headers.
   A shell-capable login with access to operator files is already trusted at the
   OS level. Restrict it accordingly.
3. On the client, configure an approved SSH alias with the expected user,
   key and verified server key. The command uses the system `ssh` executable
   without a shell. It requests `vt-bridge relay` with no PTY, requires batch
   authentication and strict host key checks, disables forwarding and uses
   server-alive checks. Optional `VTB_SSH_CONFIG` selects an absolute path to
   a trusted [SSH client configuration](https://man.openbsd.org/ssh_config).

## Use an existing remote session

Use a fresh PowerShell terminal with the matching local client installed.
This example uses an ordinary reader grant. For an agent grant requiring a
[per-chat UUID](ACCESS.md#shared-agent-grants), pass `--conversation-id UUID`
on `read` and other applicable calls.

```powershell
$env:VTB_SSH_HOST = 'approved-review'
$info = vt-bridge info | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$info.brokerRunning) { throw 'Discovery failed' }
$info | Select-Object sshHost, runtimeId, brokerInstanceId, access
# Verify all four with the operator before selecting a target.
$env:VTB_SSH_RUNTIME_ID = $info.runtimeId
$env:VTB_BROKER_INSTANCE_ID = $info.brokerInstanceId
vt-bridge list --status active
$sessionId = Read-Host 'Enter the verified remote session UUID'
vt-bridge read $sessionId
```

Use the same environment for the MCP server. Start it from the **client**
installation. The paths in the remote info payload refer to the target
machine. Keep the remote UUID with the host and instance identifiers. Explicit
`cwd` values for remote creates refer to the target filesystem. Remote `attach`
renders the target session locally. A permitted `open` asks the target desktop to
launch a window. Run local operations in their original terminal without
the remote selectors.

## Relay contract and failures

The SSH command uses the same bounded JSON-lines framing and IDs as
[the protocol](PROTOCOL.md). The first message is a transport hello with
`minProtocol`, `maxProtocol`, optional `role`, `requireCapabilities`,
`lifecycleEvents` and the real `permissionProfile`. It must omit `token` and
`principalId`. The relay authenticates locally with its assigned grant and
can narrow it to observer mode. Operator access, automatic startup and
fallback to a local runtime are disabled. Subsequent calls use the normal
protocol, including the instance guard. Each CLI command opens a fresh SSH connection.
MCP reuses authenticated SSH connections with one active call per connection.
A viewer holds its own connection.

Handle `SSH_HOST_KEY`, `SSH_AUTH_FAILED` and `SSH_UNAVAILABLE` separately from
target broker errors. An unavailable shell helper or an unrecognized SSH error
can also produce `SSH_UNAVAILABLE`. Resolve host verification with the operator.
On disconnect, keep the original operation ID. Reconnect to the pinned
instance, check the lease, query the operation and synchronize the screen.
When the result is unknown, inspect independent evidence before acting.
Losing the forwarding connection leaves the running broker and PTY on the
target. A broker restart needs fresh grants and a newly verified selection.

## Reproduce

`npm run test:relay` uses isolated stdio and a real broker. The optional
`python test/ssh-loopback.py` uses OpenSSH, Python 3.10+, Paramiko and
cryptography, two private runtimes, ephemeral keys and a temporary
127.0.0.1 listener. It exercises the encrypted transport on one machine,
deliberately loses an input receipt, verifies the original operation and
tests a local human taking control from the SSH agent and handing it back.
Site acceptance on two hosts additionally requires approved SSH identities,
source restrictions and a real remote broker.
