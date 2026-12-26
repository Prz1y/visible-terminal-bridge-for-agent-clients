# Managed local client bindings

**English** · [简体中文](BINDINGS.zh-CN.md) · [Bridge guide](README.md)

Use a managed grant when a local CLI or stdio MCP client should keep its
operator-approved access across broker restarts. Ordinary grants remain
instance-specific. This option does not start the broker at login or install
a service. It applies on each successful startup of the same private runtime,
including startup after a crash.

## Enroll a client once

In a local operator terminal with `VTB_CREDENTIAL_FILE` and `VTB_SSH_HOST`
unset, select the intended private runtime. Check `info` for the runtime,
broker instance and operator role. If the broker is
offline, start it with the usual local `start` or `start --foreground`.
Use the CLI from the same installation as the broker.

The following PowerShell example gives one agent read access to one
session. Replace the example directory and select the verified session
UUID. Use the permissions and scope approved for the client.

```powershell
$env:VTB_RUNTIME_DIR = 'D:\private\example-runtime'
vt-bridge info
vt-bridge list --status active
$session = Read-Host 'Verified session UUID'
vt-bridge grant --managed --name local-reader --role agent --allow read --session $session
```

The result includes `bindingFile`, an absolute path, and the current
`principalId`. Enroll each client separately. Repeating the command creates
another independent authorization even with the same display name. Managed
grants require an explicit `--allow`. Repeat `--allow`, `--session` and
`--view` as needed. An omitted scope starts empty.
Use `--all-sessions` or `--all-views` only for intentionally unrestricted
scope. A UUID remains an exact UUID even if a new session reuses its name.
A restarted broker has an empty session registry, so the single-session
policy above only covers that original UUID. Enrollment with a broader
scope for future sessions requires the operator's explicit authorization.

Add [`--require-conversation`](ACCESS.md#shared-agent-grants)
to a shared agent grant with `lease` or `create` to require a UUID per chat.
Managed reissue preserves the requirement.

## Use the binding

Set these variables **in that client's configuration**. Keep its existing
`VTB_AUTO_TAKEOVER` and `VTB_AUTO_ATTACH` preferences and authorized MCP mode.
Use the exact absolute binding path under the selected runtime.

```dotenv
VTB_RUNTIME_DIR=D:\private\example-runtime
VTB_CREDENTIAL_FILE=D:\private\example-runtime\binding-<returned-uuid>.json
```

Use the exact returned `bindingFile` instead of the example path. When
migrating from a one-instance configuration, decide whether to allow
rotation across instances. A configured `VTB_BROKER_INSTANCE_ID` remains
an absolute pin and a different instance returns `STALE_INSTANCE`. For
automatic renewal use only the runtime and binding path for selection,
without that static pin. Reload a persistent adapter once for this initial
environment change. Check `info` or `terminal_info` for its delegated
identity and scope. Retire any superseded one-instance grants with
`revoke` and discontinue scripts that issue grants at each startup.

The CLI and MCP adapter resolve the binding when opening an authenticated,
instance-pinned connection. MCP reuses up to eight live connections between calls. The broker issues a
fresh principal and credential before publishing its registration, and the
adapter checks that new connections agree with any remaining live identity.
Reopen `vtbtui` if it reports a changed broker or identity. Inspect uncertain
outcomes before issuing new input. Each new instance requires a fresh lease,
secret reference and observation, and dynamic session membership starts
over. The local operator starts an offline broker. Managed binding files
are for clients in this runtime. Use ordinary delegated grants for the
[SSH relay](REMOTE.md).

## Rotate or revoke

Use the **current** `access.principalId` from the client's `info` result in
the local operator terminal. It changes on each broker restart.

* `vt-bridge rotate PRINCIPAL_ID` disconnects the old credential and
  replaces its bearer. The binding and original scope remain in effect.
* `vt-bridge revoke PRINCIPAL_ID` removes the durable policy before
  invalidating the live principal. Future starts cannot renew it. To
  authorize the client again, issue a new managed grant and explicitly
  configure its new binding path.

Keep the runtime on private storage that survives the desired restarts.
The reserved `binding-<uuid>.json` files contain authorization policy and
instance identifiers. They contain no bearer credentials. Treat them as
operator state. Restoring an old runtime backup can restore an obsolete
policy. A malformed or unsafe policy prevents startup. Inspect the private
runtime and correct the operator configuration before starting again.
Neither managed nor ordinary grants isolate mutually untrusted programs
running as the same OS user.
