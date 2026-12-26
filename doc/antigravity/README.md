# Use VTB with Google Antigravity

**English** · [简体中文](README.zh-CN.md) · [Project home](../../README.md) · [Bridge guide](../bridge/README.md) · [Other agents](../AGENT-INTEGRATION.md) · [How it works](../HOW-IT-WORKS.md)

Antigravity starts a local MCP adapter over standard input and output. With its own credential, the adapter connects to the same VTB broker as your terminal window and other authorized clients. Test reading and handoff in the existing PowerShell session before giving Antigravity access to other shells.

## 1. Generate the MCP entry

Follow the [Windows demo](../../README.md#try-it-on-windows-11) through the handoff. Leave the window open. In the original operator PowerShell at the repository root, use the existing `$cli`, `$session`, `$info` and `$view`.

This guide uses **VTB 0.5.0 (Protocol 3)**. Use the runtime and skill from the same checkout. For an existing installation, [upgrade the broker and clients together](../bridge/RELEASE.md#upgrading-to-050).

When sharing a writer across chats, pass each chat's own [`conversationId`](../bridge/INPUT.md#sharing-a-client-across-conversations) on create, acquire, snapshot, wait, input, renewal, operation lookup, release and close. Keep it stable across calls and reconnects. A process-wide value cannot distinguish chats.

You can add [`--require-conversation`](../bridge/ACCESS.md#shared-agent-grants) to the agent grant below before running it. The option is off by default. Check `access.requireConversation` in `terminal_info`. A missing UUID then returns `CONVERSATION_REQUIRED`. Grant separate credentials for independent access and revocation.

```powershell
$clientName = 'antigravity'
$grant = node $cli grant --role agent --name $clientName --session $session.id --allow read --allow lease --allow input | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Grant failed' }
$credential = Join-Path $info.runtimeDirectory "client-$($grant.principalId).json"
$entry = @{
  command = $info.nodePath
  args = @($info.cliPath, 'mcp', '--compact', '--allow-write', '--agent', $clientName)
  env = @{
    VTB_RUNTIME_DIR = $info.runtimeDirectory
    VTB_CREDENTIAL_FILE = $credential
    VTB_BROKER_INSTANCE_ID = $info.brokerInstanceId
    VTB_AUTO_TAKEOVER = '1'
  }
}
@{ mcpServers = @{ 'visible-terminal-bridge' = $entry } } | ConvertTo-Json -Depth 6
```

This prints JSON with the actual Node and CLI paths, broker instance pin and credential file path. Keep the credential value in its private file. The grant covers reading, acquiring a lease and typing in the demo session. For authorized command capture or saved terminal output, add `--allow history` when issuing the grant. Creating sessions and managing views require additional permissions.

For read-only access, edit the block before running it. Replace `--role agent` with `--role observer`, omit `--require-conversation`, keep only `--allow read` and remove `'--allow-write', '--agent', $clientName` from `args` (including the preceding comma). The [JSON example](mcp_config.example.json) shows the writer command format. For a delegated client always use the generated `env` settings.

If an authorized writer needs to create sessions in a specific directory, append `'--default-cwd', '<absolute-existing-directory>'` to `args` or set `VTB_DEFAULT_CWD` in `env` for a local broker. An explicit `cwd` in `terminal_create` takes precedence. The [general integration guide](../AGENT-INTEGRATION.md#a-stdio-mcp) explains the SSH relay case.

## 2. Add the server

1. Select the global `~/.gemini/config/mcp_config.json` (Windows `%USERPROFILE%\.gemini\config\mcp_config.json`) or workspace-specific `.agents/mcp_config.json` and back up the existing file.
2. If the file is new, paste the complete JSON. For an existing configuration, merge the `visible-terminal-bridge` entry into `mcpServers` and retain all other entries. Keep local configuration out of version control.
3. Reload the server in Antigravity's MCP settings, or restart the app if needed. In Antigravity CLI, use `/mcp` to inspect and reload the server. [Antigravity MCP documentation](https://antigravity.google/docs/mcp/)

The adapter exposes **10 read tools** by default and **20 total** with `--allow-write`. A visible tool can still return `FORBIDDEN`. The broker enforces the actual grant. See the [tool list](../bridge/README.md#mcp-tool-reference).

## 3. Install the optional skill

The [skill](../../antigravity/visible-terminal-bridge/SKILL.md) explains how to check the target, acquire a lease, wait for output and hand control back. For a first global installation, run this from the source checkout.

```powershell
$dest = Join-Path $HOME '.gemini\config\skills\visible-terminal-bridge'
if (Test-Path $dest) { throw 'Skill already exists. Review local settings before updating.' }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path .\antigravity\visible-terminal-bridge\* -Destination $dest -Recurse
Test-Path (Join-Path $dest 'SKILL.md')
```

For a project-only installation, put the same folder under `<workspace>/.agents/skills/`. Antigravity CLI can reload skills with `/skills reload` or a new conversation. [Skill discovery documentation](https://antigravity.google/docs/customization-discovery/)

To prefer VTB for authorized interactive SSH and serial or SOL debugging, copy the paragraph in the [example rule](visible-terminal-bridge.example.md) into a rule file under `~/.gemini/config/rules/`.

## 4. Verify the connection

For read-only access, ask only for the session list and screen. With the writer grant, try the following check.

> Call `terminal_info`, then `terminal_list` with `status: active`. Show the version, protocol, broker instance, granted principal and demo session UUID. Keep a UUID for this chat and pass it as `conversationId` on snapshot, lease, input and receipt calls. Read the demo screen. If available at an empty PowerShell prompt, acquire with `includeSnapshot:true` and inspect the returned screen. Use the lease, generation, inspected revision and a new `operationId` to run `Write-Output ('VTB_READY_' + $PID)`. Verify the new output against the session PID and release the lease. Leave the session open.

Compare the response with the original PowerShell.

| Check | Expected result |
| --- | --- |
| `protocol` and `health.status` | `3` and `ready` |
| `access.displayName` and `access.principalId` | `antigravity` and `$grant.principalId` |
| `runtimeId` and `brokerInstanceId` | Same as `$info.runtimeId` and `$info.brokerInstanceId` |
| Session UUID and printed PID | Same as `$session.id` and `$session.pid` |
| `compact` and `writeEnabled` | Both true with the writer entry above |

![Antigravity holds the lease in a Windows Terminal view](../images/20261224103615.png)

The bottom row shows `AGENT antigravity` while the lease is held. Type to take over. Press `Ctrl+]`, release the keys, then press `g` to hand back the current context. To require explicit takeover during agent control, set `VTB_AUTO_TAKEOVER` to `"0"` in the environment opening a new view and use `Ctrl+]` then `t`. Existing views retain their setting.

## SSH and hardware test terminals

After verifying the connection, give Antigravity the authorized session UUID and task. Ordinary `ssh -tt user@host` runs in the shared shell, preserving the login across MCP calls. Verify host keys and the connected machine and workload. For hardware console diagnostics, start an external interactive serial client or BMC SOL client in the shared PTY. You can take over for menu selections and sensitive prompts, then hand the live context back to the agent.

For nonsecret foreground shell commands on a local broker, `terminal_input.capture` can return command status and separated stdout/stderr previews when the grant includes `history`. For continuous console logs, enable `captureOutput` at session creation and start the collector before the workload. Full logs stay local. [SIT workflow](../bridge/SIT.md) · [Command capture options](../bridge/CLIENTS.md#capture-a-foreground-command) · [Private input](../bridge/SECRETS.md)

## Troubleshooting

- **No server or outdated tools.** Check JSON syntax, absolute paths and loaded server version. Verify `terminal_info` reports Protocol 3 and `terminal_output` is listed. In the 0.5.0 writer, `terminal_create` accepts `conversationId`, `operationId` and `attach`, and `terminal_input` accepts `capture` and `replies`. If you see `UNSUPPORTED_VERSION`, reload matching adapter and broker components.
- **Empty session list.** Check the instance and grant scope. The agent may see a session without permission to inspect its views.
- **Need to open windows or manage sessions.** Issue a new grant with the approved permissions. Creating a session, opening a view and closing a session are separate operations. [Grant rules](../bridge/ACCESS.md#grant-rules)
- **Broker restarted.** Ordinary grants and old instance pins expire. Select a current session, generate a new entry and reload. If the host reclaims background processes, start the broker in a persistent operator terminal with `node $cli start --foreground`.

To remove access, revoke the correct principal with `node $cli revoke $grant.principalId` in the operator console, then remove just this server entry. Revocation leaves the underlying shell running.
