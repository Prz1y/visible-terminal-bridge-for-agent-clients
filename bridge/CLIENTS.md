# Connect a CLI or MCP client

Use the installed `vt-bridge` bin or `node src/cli.js` in this directory. Connect
with the same runtime, assigned [grant](ACCESS.md) and approved permissions for
all operations. Pick a dedicated credential for every logical client. A name
is a label, not proof of identity. The local operator default is powerful.
A CLI invocation or a single MCP call may use a fresh IPC connection.

## Select one session

1. Read `info` or `terminal_info`. Verify the intended local or [SSH endpoint](REMOTE.md),
   `runtimeId`, `health.status`, `brokerInstanceId`, effective `access` and
   advertised methods. Pin the verified UUID with `VTB_BROKER_INSTANCE_ID`.
   An SSH endpoint returns paths on its host. Only use local paths for local tools.
2. Use `list --status active` and snapshot the exact UUID. Check machine
   identity, occupancy, prompt or TUI and control before sending input. An
   attached read-only view is for observation. `attach` runs in the current
   interactive terminal. `open` / `terminal_attach` requests a desktop view.
3. Obtain a lease for the intended principal, read the screen again after
   handoff and pass the current generation. Renew before expiry while
   authorized. A successful submission describes the local input, not a
   remote exit code. On human takeover stop writing. Wait for explicit
   grant before obtaining a new lease. Leave unfinished human input intact.

Example in PowerShell for an authorized, idle local PowerShell session.
Set `$id` to a verified session UUID. Keep lease values in memory.

```powershell
$held = vt-bridge acquire $id --agent review --ttl-ms 60000 | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not acquire input' }
$screen = vt-bridge read $id --structured | ConvertFrom-Json
if ($LASTEXITCODE -or $held.control.generation -ne $screen.control.generation) { throw 'Read control again' }
$gen = $held.control.generation
$op = [guid]::NewGuid().ToString()
$held.lease | vt-bridge line $id --lease-stdin --generation $gen --operation-id $op --expect $screen.revision --text "Write-Output ('VTB_'+'READY')" --until VTB_READY
vt-bridge operation-status $id --operation-id $op
$held.lease | vt-bridge renew $id --generation $gen --lease-stdin
$held.lease | vt-bridge release $id --lease-stdin
```

Generate an operation UUID **before** each input. If the reply is lost, query
the same ID on the pinned instance and session. For a submitted input,
inspect the result. For an unknown outcome, check independent evidence.
Do not resend automatically. On an old instance or revoked lease, recheck
the actual target. The CLI preserves older `--lease` syntax for compatibility.
Piping with `--lease-stdin` keeps the lease out of command arguments.
One invocation only has one stdin source.

## Bounded reads

| CLI | MCP | Behavior |
| --- | --- | --- |
| `read ID --structured [--since REV]` | `terminal_snapshot` with `structured: true` | Grid, cursor and state. Replace the base when a full snapshot is returned. |
| `events ID [--since REV] [--generation N] [--timeout MS]` | `terminal_events` | Current structured snapshot on first call or if state changed. Otherwise wait for one event. Default 10 s, maximum 300 s. |
| `operation-status ID --operation-id UUID` | `terminal_operation_status` | Read your own submission state, including unknown results. |
| `secret-status --stdin` | `terminal_secret_status` | Check only the authorized reference state and expiry. |
| `logs ID [--after N] [--limit N]` | `terminal_logs` | Authorized audit metadata. Use page.next for the following after cursor. |
| `logs ID --recording [--jsonl]` | `terminal_replay` | Authorized recording page. In JSONL mode stdout contains only entries, stderr carries page metadata. Inspect gap and more. |

Use a persistent protocol subscription for continuous viewing. A bounded
agent observation uses one dedicated subscription and closes that connection
on return. A timeout leaves the session untouched. For missed state, a
control-only event or a missing base, read a new permitted snapshot. Never
infer a private screen from earlier updates. Use the operator's approved
private workflow. Only a local operator can register a value via
`secret --stdin`. Bind it with `--for`, `--env-name`, `--operation-id` and
`--ttl-ms` as appropriate. For a different recipient supply an environment
name or a creation operation UUID. Pass a JSON name-to-reference map to
`new --env-refs-stdin --operation-id UUID` or use MCP `envRefs`.
A trusted local operator can pipe a reference to `revoke-secret --stdin`.
Never put the underlying value into a line, tool argument, transcript or report.

## MCP stdio

```json
{
  "command": "node",
  "args": ["/path/to/bridge/src/cli.js", "mcp"],
  "env": {
    "VTB_RUNTIME_DIR": "/path/to/private/runtime",
    "VTB_CREDENTIAL_FILE": "/path/to/private/assigned-file.json"
  }
}
```

Configure `--allow-write` and `--agent <label>` only for an approved writer.
The nine default tools and ten opt-in tools are listed in the
[tool table](../README.md). In addition to reads, writers can create, open,
focus and detach views, acquire, renew, send, release, close and forget.
Opening a desktop view may require a supported terminal host. Discover
methods and grant limits before use. Use exact UUIDs for close, forget,
operation lookups and logs. Closing a running session additionally needs
the current lease, confirmation and user authorization. A separate host
console fallback has independent state and cannot override a denial.
