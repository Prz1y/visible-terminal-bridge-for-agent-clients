# A delegated VTB connection over OpenSSH

**English** · [简体中文](REMOTE.zh-CN.md) · [Bridge guide](README.md)

The default endpoint is the local user pipe or Unix socket. The host that
runs the broker owns the managed PTY, screen, access checks, input lease
and operation records. Choose the connection according to where that
broker should run.

| Goal | Connection |
| --- | --- |
| Share SSH to a test server | Run OpenSSH in a local VTB PTY. The test server needs its normal SSH service. |
| Share a UART or BMC Serial over LAN (SOL) console | Run a compatible command-line serial or SOL program in a local VTB PTY. Use that program's device and authentication settings. |
| Collaborate on a session owned by a broker on another host | Configure the delegated SSH relay in this guide using `VTB_SSH_HOST`. A matching VTB broker and relay are required on the target. |

For [system integration testing](SIT.md), the local PTY routes SSH or
serial input to the running client program. The remote device receives
the commands or keys through that program. The program's PID and exit
status are local to the broker host. Check SSH, SOL and hardware state
at the actual target. Keep `VTB_SSH_HOST` unset for these local sessions.

The local adapter also supports `line --capture ssh-bash` or MCP
`terminal_input.capture` with `ssh-bash` for nonsecret foreground Bash
commands within an interactive SSH shell. Here `VTB_CAPTURE_SSH_HOST`
selects the approved SFTP alias. Verify it matches the actual host and
account of the Bash shell. This transfer uses a temporary remote directory
and leaves the [full command logs](CLIENTS.md#command-receipts-and-guided-replies)
on the local adapter host. Both command capture and guided replies require
a local VTB broker connection.

## Operator setup

1. On the target start the approved persistent broker in its private
   runtime, using the matching Protocol 3 installation. Use [local grants](ACCESS.md)
   to issue a separate ordinary delegated credential for each SSH identity.
   The relay rejects [managed bindings](BINDINGS.md). Grant only the
   required sessions and operations. An observer can start with `read`.
   A human viewer needs `read`, `attach` and optionally `human-input`
   and `resize`. An agent writing an existing session needs `read`,
   `lease` and `input`.
2. Configure the target SSH service through its administrator. For each
   client bind its authenticated identity to a **fixed command** running
   under the broker account with the matching private credential file.
   Restrict allowed source addresses, forbid other commands, PTY
   allocation, arbitrary environment forwarding, port forwarding and
   agent forwarding. Use a dedicated SSH key and server-enforced policy
   such as OpenSSH [authorized_keys restrictions](https://man.openbsd.org/sshd#AUTHORIZED_KEYS_FILE_FORMAT).
   An example of the policy shape is
   `restrict,from="<approved CIDR>",command="/opt/vtb/relay-for-review" <public key>`.
   The wrapper is operator-owned. It ignores the requested command and uses
   fixed, trusted paths. On a Unix target use a wrapper like this.

   ```sh
   #!/bin/sh
   export VTB_RUNTIME_DIR=/private/path/to/this/broker
   export VTB_CREDENTIAL_FILE='/private/path/to/this/broker/client-<principal-uuid>.json'
   exec /opt/vtb/bin/vt-bridge relay
   ```

   Replace the sample paths and ID before use. The forced command must have
   Node available and stdout reserved for JSON lines. VTB relies on the
   existing SSH service and its administrator-managed authorization policy.
   A shell-capable login with access to operator files is already trusted
   at the OS level. Restrict it accordingly.
3. On the client, configure an approved SSH alias with the expected user,
   key and verified server key. The host selector accepts letters, digits,
   dots, underscores and hyphens (1–128 characters, first character
   alphanumeric). Set the SSH user in the trusted configuration. The
   client invokes the system `ssh` directly and requests `vt-bridge relay`
   with no SSH PTY. It requires batch authentication and strict host key
   checks, disables forwarding, connection multiplexing and LocalCommand,
   and uses server-alive checks. Optional `VTB_SSH_CONFIG` selects an
   absolute path on the client host to a trusted
   [SSH client configuration](https://man.openbsd.org/ssh_config).

## Use an existing remote session

Use a fresh PowerShell terminal with the matching local client installed.
Leave `VTB_CREDENTIAL_FILE` unset in this relay environment because the
server-side forced command selects the grant. For initial discovery,
omit any previous instance or remote runtime pins. This example uses an
ordinary reader grant. For an agent grant requiring a
[per-chat UUID](ACCESS.md#shared-agent-grants), pass `--conversation-id UUID`
on `read` and other applicable calls.

```powershell
$env:VTB_SSH_HOST = 'approved-review'
$info = vt-bridge info | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$info.brokerRunning -or $info.transport -ne 'ssh') { throw 'Discovery failed' }
$info | Select-Object sshHost, runtimeId, brokerInstanceId, protocol, access
# Verify the displayed endpoint, instance, protocol and grant with the operator.
$env:VTB_SSH_RUNTIME_ID = $info.runtimeId
$env:VTB_BROKER_INSTANCE_ID = $info.brokerInstanceId
vt-bridge list --status active
$sessionId = Read-Host 'Enter the verified remote session UUID'
vt-bridge read $sessionId
```

Use the same environment for the MCP server, starting it from the
**client** installation. The paths in the remote info payload refer to the
target machine. Keep the remote session UUID with the host, runtime and
instance identifiers. Explicit `cwd` values for remote creation refer to
the target filesystem. With no explicit working directory, the broker
uses its own working directory. Remote `attach` renders the target
session locally. A permitted `open` asks the target Windows Terminal host
to launch a window. Availability depends on the target platform and desktop context. Check
`state` and `reason` in an `open` receipt, or `view` and `attachError`
in a creation receipt with automatic attachment. Run local
operations in their original terminal environment.

## Relay contract and failures

The SSH command uses the same bounded JSON-lines framing and IDs as
[Protocol 3](PROTOCOL.md). The first message is a transport hello with
`minProtocol`, `maxProtocol`, optional `role`, `requireCapabilities`,
`lifecycleEvents` and the real `permissionProfile`. It must omit `token`
and `principalId`. The relay authenticates locally with its assigned
ordinary grant and can narrow it to observer mode. Operator access,
automatic startup and local fallback are disabled. Subsequent calls use
the normal protocol, including the instance guard. Each CLI command
opens a fresh SSH connection. MCP reuses up to eight authenticated SSH
connections, with one active call per connection. A viewer holds its own
connection.

Handle `SSH_HOST_KEY`, `SSH_AUTH_FAILED` and `SSH_UNAVAILABLE` according
to the transport error. An unavailable shell helper or an unrecognized
SSH error can also produce `SSH_UNAVAILABLE`. Check the verified host
key, SSH identity and target fixed command with the operator. A target
grant or protocol rejection requires checking the target broker separately.

If the relay disconnects after input, the submitted operation may have
already reached the running PTY. Keep the original operation ID.
Reconnect to the pinned instance, check control and the lease, query
the operation and synchronize the screen. When the result is unknown,
inspect independent evidence before acting. The running target broker
continues to own its PTY after a forwarding connection is lost. A broker
restart needs fresh grants and a newly verified selection. When SSH or
SOL is itself the program running in that PTY, apply the same distinction
between viewer disconnect, local process exit and actual device task state
described in [PTY behavior](PTY.md).

## Reproduce

From the source checkout's `bridge/` directory, `npm run test:relay` uses
isolated stdio and a real broker. The optional `python test/ssh-loopback.py`
uses OpenSSH, Python 3.10+, Paramiko and cryptography, two private runtimes,
ephemeral keys and a temporary 127.0.0.1 listener. It exercises the
encrypted transport on one machine, deliberately loses an input receipt,
verifies the original operation and tests a local human taking control
from the SSH agent and handing it back. Where Bash 5 and SFTP are
available, the fixture also exercises interactive SSH command capture and
transfer failures. Site acceptance on two hosts additionally requires
approved SSH identities, source restrictions and a real remote broker.
