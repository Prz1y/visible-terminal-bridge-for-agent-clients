# Local identities and grants

**English** · [简体中文](ACCESS.zh-CN.md) · [Bridge guide](README.md)

A credential authenticates one principal for the life of this broker. Display
names may repeat. The broker checks the principal, effective permissions and
exact targets on every [protocol](PROTOCOL.md) operation. The broker owns the
PTY, screen parser and input arbiter. Windows isolates native handles in a
[broker child](PTY.md). No client owns a second PTY.

## Operator workflow

Start the broker under the authorized local OS account. With
`VTB_CREDENTIAL_FILE` **unset**, the CLI uses the private local operator
credential, `operator.json`. Treat this default as full local operator access.
Use it only for authorized local collaboration. Use a separate grant per client.
The discovery file `broker.json` contains endpoint, PID, protocol, runtime ID and broker instance ID.
There is no shared token login or protocol 1 fallback.

In an operator terminal, with the shared private runtime selected and
`$session.id` from an authorized session, run the following in `bridge/`.

```powershell
$reader = node src/cli.js grant --role observer --name review --session $session.id | ConvertFrom-Json
$writer = node src/cli.js grant --role agent --name review --session $session.id --allow read --allow lease --allow input | ConvertFrom-Json
$directory = (node src/cli.js info | ConvertFrom-Json).runtimeDirectory
$readerFile = Join-Path $directory "client-$($reader.principalId).json"
```

Deliver only the assigned private file through an approved local channel.
The client environment selects the same `VTB_RUNTIME_DIR` and the absolute
`VTB_CREDENTIAL_FILE` path (for example, the value of `$readerFile`).
Keep secrets out of arguments, tool calls, logs and source control. Each
credential file contains a principal UUID and a random 32-byte bearer secret
encoded as hex. Protect copies to the same standard. The operator should
withhold access to other credential files using the surrounding OS or sandbox.

Check the client's `node src/cli.js info` or `terminal_info` response for
`access.principalId`, role, effective permissions and scopes. Each new connection reads the selected credential. MCP can reuse a connection
until it closes or the broker revokes it. Rotate or revoke the grant to
invalidate active clients. A missing or invalid explicit file blocks new connections. A delegated client cannot start a broker.
MCP requests observer mode by default. Explicit `mcp --allow-write` requests
agent mode and exposes write tools. The broker can deny that role or individual
calls. A profile string can cause a denial and can never grant a permission.

From the operator terminal, rotate or revoke by UUID.

```powershell
node src/cli.js rotate $reader.principalId
node src/cli.js revoke $writer.principalId
```

Rotation preserves the ID and scope, atomically replaces the file and
disconnects the old authenticated peers. Redistribute private copies after
rotation. Revocation disconnects those peers, invalidates the credential and
removes the issued file. To change scope, revoke and issue a new grant. Neither
action kills an existing PTY, cancels submitted input or silently grants another
agent control. Both invalidate the affected lease. Use an authorized human
handoff when needed.
Clean shutdown removes issued credentials. After a crash, stale credentials
cannot authenticate to a new broker. The private `broker.owner` record binds
issued filenames to principal IDs for [instance-specific cleanup](BROKER.md).
Reissue ordinary grants after restart. [Managed local bindings](BINDINGS.md) instead renew the explicit policy with a fresh principal and credential at startup. The live lifecycle feed requires `read` and
enforces the same session and view visibility as inventory.

## Shared agent grants

VTB 0.4.0 adds the optional `--require-conversation` flag.
For a client serving several chats, use matching builds with
`grant.requireConversation` and `create.conversationId`. The operator can
require [per-chat UUIDs](INPUT.md#sharing-a-client-across-conversations)
on an agent grant with lease or create permission. For one existing session
the following example grants read, lease and input only.

```powershell
$writer = node src/cli.js grant --name shared --role agent --require-conversation --session $session.id --allow read --allow lease --allow input | ConvertFrom-Json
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

- All authenticated clients get scoped inventory and discovery. `history`,
  `attach`, `input` and `open` require `read`. Diagnostic logs stay private
  to the local operator. The separate [audit journal](AUDIT.md) requires
  `audit` and `read` for metadata. Screen exports additionally require
  `history` and `recording`. All streams are disabled by default.
- `attach` permits passive viewing. `human-input` and `resize` each require
  `attach`. Only the first eligible viewer can resize the shared PTY.
  `private-input` requires `human-input`. Grant it only to an operator who
  should control a [private interaction](SECRETS.md).
- `open` allows a local interactive Windows Terminal launch. The operator's
  desktop viewer binds the pending view. The opener owns its view record but
  cannot send human input through that launch. Both the host view and its
  session must be visible for a tab. `close-others` requires `close-view`.
  Neither permission lets an agent close the view currently held by a
  human. Wait for that person to detach or hand off explicitly.
- `secret-use` requires `create`. Register a one-use value for a specific
  recipient by specifying a principal ID and either a variable name or a
  create operation UUID. Without `--for` only the
  operator identity can use it, including its write-enabled MCP adapter.
  Child programs may echo inputs or print their environment. Only launch
  trusted programs with secrets. See [secret scope, status and expiry](SECRETS.md).
- The broker binds agent leases to principal ID. Delegated clients use the
  operator-assigned display name. Local operator aliases retain the existing
  `--agent` coordination check. For a running PTY, a delegated agent must use
  the exact session ID, its current lease and explicit confirmation. With the
  CLI, pipe that lease to `close SESSION_ID --confirm --stdin`.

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

`npm run test:access` exercises direct IPC, CLI and stdio MCP with synthetic
principals and real PTYs, including rotation and disclosure checks. It verifies
the current platform's permissions and rejects a deliberately non-private
test file. Windows coverage includes the actual directory, credential files
and named pipe ACL. Unix execution requires a separate Unix test host.
