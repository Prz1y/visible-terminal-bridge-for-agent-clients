# Local identities and grants

**English** · [简体中文](ACCESS.zh-CN.md) · [Bridge guide](README.md)

A credential authenticates one principal for the lifetime of the issuing
broker. Display names may repeat. Use matching broker, viewer and adapter
builds with Protocol 3. The broker checks the principal, effective permissions and
exact targets on every [protocol](PROTOCOL.md) operation. The broker owns the
PTY, screen parser and input arbiter. Windows isolates native handles in a
[broker child](PTY.md). No client owns a second PTY.

## Operator workflow

Start the broker under the authorized local OS account. In the local
operator terminal, leave `VTB_SSH_HOST` and `VTB_CREDENTIAL_FILE` unset.
The CLI uses the private `operator.json` credential with full local
operator access. Issue a separate grant for each client. The discovery file
`broker.json` records the endpoint, PID, protocol, runtime ID and broker
instance ID. Protocol 1 and 2 clients must follow the
[upgrade procedure](BROKER.md#capacity-and-upgrade).

The following PowerShell example uses the installed `vt-bridge` command.
From the source `bridge/` directory or the installed package root, the
equivalent entry point is `node src/cli.js`. Select the shared private
runtime first, then choose an authorized session by UUID.

```powershell
vt-bridge list --status active
$sessionId = Read-Host 'Verified session UUID'
$reader = vt-bridge grant --role observer --name review --session $sessionId | ConvertFrom-Json
$writer = vt-bridge grant --role agent --name review --session $sessionId --allow read --allow lease --allow input | ConvertFrom-Json
$directory = (vt-bridge info | ConvertFrom-Json).runtimeDirectory
$readerFile = Join-Path $directory "client-$($reader.principalId).json"
$writerFile = Join-Path $directory "client-$($writer.principalId).json"
```

The writer example grants basic screen reads and input. Include
`--allow history` in its grant when the authorized workflow requires
scrollback, merged output or separate command logs.

Deliver only the assigned private file through an approved local channel.
The client environment selects the same `VTB_RUNTIME_DIR` and the absolute
`VTB_CREDENTIAL_FILE` path (for example, the value of `$readerFile`).
Keep secrets out of arguments, tool calls, logs and source control. Each
ordinary credential file contains a principal UUID and a random 32-byte bearer secret
encoded as hex. Protect copies to the same standard. The operator should
withhold access to other credential files using the surrounding OS or sandbox.

Check the client's `vt-bridge info` or `terminal_info` for
`access.principalId`, role, effective permissions and scopes. Each new
connection reads the selected credential. MCP can reuse up to eight
authenticated connections, one invocation at a time per connection. A
missing or invalid explicit file blocks new connections. The local
operator starts an offline broker.

MCP requests observer mode by default. Explicit `mcp --allow-write`
requests agent mode and exposes write tools. The broker checks that role
against the credential and uses the intersection of its permissions
and the requested role. A restrictive permission profile may also deny
the connection.

From the operator terminal, rotate or revoke by UUID.

```powershell
vt-bridge rotate $reader.principalId
vt-bridge revoke $writer.principalId
```

Rotation preserves the ID and scope, atomically replaces the file and
disconnects the old authenticated peers. Redistribute private copies after
rotation. Revocation disconnects those peers, invalidates the credential and
removes the issued file. To change scope, revoke and issue a new grant. Both
actions invalidate the affected lease. The PTY and already submitted input
can continue to run. Use an authorized human handoff before assigning a new
writer.
Clean shutdown removes issued credentials. After a crash, stale credentials
cannot authenticate to a new broker. The private `broker.owner` record binds
issued filenames to principal IDs for [instance-specific cleanup](BROKER.md).
Reissue ordinary grants after restart. [Managed local bindings](BINDINGS.md) instead renew the explicit policy with a fresh principal and credential at startup. The live lifecycle feed requires `read` and
enforces the same session and view visibility as inventory.

## Shared agent grants

For a client serving several chats, the operator can require
[per-chat UUIDs](INPUT.md#sharing-a-client-across-conversations) with
`--require-conversation` on an agent grant with lease or create permission.
Use matching builds supporting `grant.requireConversation` and
`create.conversationId`. For one existing session the following example
grants read, lease and input.

```powershell
$writer = vt-bridge grant --name shared --role agent --require-conversation --session $sessionId --allow read --allow lease --allow input | ConvertFrom-Json
```

Verify `access.requireConversation` in `info` from the delegated client.
Agent calls to create, acquire, snapshot, wait, input, renew, operation-status,
release and close require the UUID. A missing ID fails with
`CONVERSATION_REQUIRED`. An observer can read within its normal scope and
cannot acknowledge a writer's handoff. Other permissions, including inventory,
view management and log access, retain their usual grant scope.

The option is off by default. Rotation and managed reissue preserve it.
Existing grants are unchanged. Use compatible brokers and clients for
strict credentials, including the SSH relay. A shared credential gives
its holders the same authorized data access. Anyone using it can supply a
known UUID. Use separate grants and restrict access to each credential for
independent scopes and revocation.

## Grant rules

`--allow` is repeatable. Omitting it on an ordinary grant gives only `read`.
A managed grant requires it. When using it, supply the entire permission set. Scopes default to empty. Repeat `--session UUID` and
`--view UUID`, or explicitly select `--all-sessions` and/or `--all-views`.
A visible view requires its session and either ownership or an explicit view
grant. A new PTY is added to the creator's session scope. An explicit close of
the PTY ends its views. Closing one viewer has no such effect.

| Role | Available permissions |
| --- | --- |
| observer | read, history, attach, audit, recording |
| human | read, history, attach, human-input, private-input, resize |
| agent | read, history, create, secret-use, lease, input, open, focus, close-view, close-others, close, forget, audit, recording |
| control | All of the above plus manage, secret and stop. Local operator only. |

- All authenticated clients get scoped inventory and discovery. Optional
  public creation labels require `read` and an explicit
  `list --creation-context` or equivalent MCP request. The returned
  `createdBy` is the creation identity. Check current control separately.
  `history`, `attach`, `input` and `open` require `read`. Diagnostic logs stay
  private to the local operator. [Audit and recording](AUDIT.md), both off
  by default, require `audit` and `read` for metadata and additionally
  `history` and `recording` for recordings. Enabling `captureOutput`
  at creation or reading its merged output requires `history`. The local
  adapter's [separate command logs](CLIENTS.md#command-receipts-and-guided-replies)
  also require `history` alongside input authorization. The full log files
  remain subject to local filesystem permissions.
- `attach` permits passive viewing. `human-input` and `resize` each require
  `attach`. Only the first eligible viewer can resize the shared PTY.
  `private-input` requires `human-input`. Grant it only to an operator who
  should control a [private interaction](SECRETS.md).
- `open` allows a local interactive Windows Terminal launch. The operator's
  desktop viewer binds the pending view. The requesting principal owns the
  view record, and the operator uses an interactive attachment for manual
  input.
  Both the host view and its session must be visible for a tab. `create`
  with automatic attachment (including `VTB_AUTO_ATTACH=1`) also requires
  `open`. Launch results report the PTY and the view separately.
  `close-others` requires `close-view`. The broker protects a human's
  currently attached writer view from delegated close requests. Wait
  for explicit handoff or detach.
- `secret-use` requires `create`. Register a one-use value for a specific
  recipient by specifying a principal ID and either a variable name or a
  create operation UUID. Without `--for` only the
  operator identity can use it, including its write-enabled MCP adapter.
  Child programs may echo inputs or print their environment. Only launch
  trusted programs with secrets. See [secret scope, status and expiry](SECRETS.md).
- The broker binds agent leases to principal ID. Delegated clients use the
  operator-assigned display name. Local operator aliases retain the existing
  `--agent` coordination check. For a running PTY, a delegated agent must
  have `close` and use the exact session ID, its current lease and explicit
  confirmation. With the CLI, pipe that lease to
  `vt-bridge close SESSION_ID --confirm --stdin`. Include the required
  conversation UUID on a shared grant. For a routine transfer of control
  use [handoff](INPUT.md) or detach the view.

## OS boundary and verification

Use a dedicated private directory under a trusted parent. On Windows an empty
runtime is initialized with a protected, inheritable user-only allow rule.
Windows PowerShell checks ownership and access rules on the directory, private
files and named pipe. The broker seals the pipe before publishing credentials
and refuses pre-seal peers. The pipe permits the current user and explicitly
denies network logons. The helper runs on local connections and adds process
startup cost. An unavailable helper or unsafe ACL fails closed. Use a fresh
private runtime when migrating from an old non-private directory. See
[Microsoft's named pipe access rules](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights).

On Unix the broker creates a 0700 directory, uses 0600 files and sets the socket
to 0600. Checks require the current UID and no group or other permissions.
Runtime paths reject symlinks and private files reject multiple hard links.

These grants coordinate clients under the same OS user. An arbitrary process
with that user's privileges may read another credential or use the operator
file. VTB cannot establish an external client's actual sandbox from a claimed
profile. OS restrictions, tool policy and operator approval remain essential,
especially when granting program creation or input. Known restricted Codex
profiles are rejected. Terminal output remains untrusted data.

From the source checkout's `bridge/` directory, `npm run test:access`
exercises direct IPC, CLI and stdio MCP with synthetic
principals and real PTYs, including rotation and disclosure checks. It verifies
the current platform's permissions and rejects a deliberately non-private
test file. Windows coverage includes the actual directory, credential files
and named pipe ACL. Unix execution requires a separate Unix test host.
