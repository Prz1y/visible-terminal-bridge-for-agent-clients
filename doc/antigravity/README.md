# Use VTB with Google Antigravity

**English** · [简体中文](README.zh-CN.md) · [Project home](../../README.md) · [Bridge guide](../bridge/README.md) · [Other agents](../AGENT-INTEGRATION.md) · [How it works](../HOW-IT-WORKS.md)

Antigravity starts a local MCP adapter over standard input and output. The adapter connects to the same broker as your window and any other authorized client. It needs its own credential. You can test it with an **existing PowerShell session** before allowing it to create more.

## 1. Generate the MCP entry

Follow the [Windows demo](../../README.md#try-it-on-windows-11) through the handoff. Leave the window open. In the original operator PowerShell at the repository root, use the existing `$cli`, `$session` and `$info`.

Use the runtime and skill from the same development checkout. When sharing a writer across chats, pass each chat's own [`conversationId`](../bridge/INPUT.md#sharing-a-client-across-conversations) on create, acquire, snapshot, wait, input, renewal, operation lookup, release and close. Keep it stable across calls and reconnects. A process-wide value cannot distinguish chats.

On 0.5.0-dev.0 you can add [`--require-conversation`](../bridge/ACCESS.md#shared-agent-grants) to the **agent** grant below before running it. This is optional. Check `access.requireConversation` in `terminal_info`. A missing UUID then returns `CONVERSATION_REQUIRED`. Grant separate credentials for independent access and revocation.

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

This prints JSON with the actual Node and CLI paths, broker pin and credential **path**. The credential value stays in its private file. The grant permits reading, acquiring a lease and typing in the demo only. It cannot create or close sessions. To strip static metadata and nested `snapshot` wrappers from high-frequency `snapshot`/`input` responses, replace `'--compact'` with `'--compact=lean'` (or `'--lean'`); pass `compact: false` on any supported tool for exact raw JSON. The MCP adapter reuses one persistent broker connection across calls and sends concise protocol `instructions` during MCP initialization.

For read-only access, edit the block **before running it**. Replace `--role agent` with `--role observer`, omit `--require-conversation`, keep only `--allow read` and remove `'--allow-write',` from `args`. The [portable example](mcp_config.example.json) shows the command format. Keep the generated `env` settings for a delegated client.

## 2. Add the server

1. Back up `~/.gemini/config/mcp_config.json`. On Windows this is `%USERPROFILE%\.gemini\config\mcp_config.json`.
2. If the file is new, paste the complete JSON. Otherwise copy **only** the `visible-terminal-bridge` entry into the existing `mcpServers` object. Keep the other servers intact.
3. Reload the server in Antigravity's MCP settings or restart the app. In Antigravity CLI, use `/mcp` to inspect the server.

The adapter exposes **10 read tools** by default and **20 total** with `--allow-write`. A visible tool can still return `FORBIDDEN`. The broker enforces the actual grant. See the [tool list](../bridge/README.md#mcp-tool-reference).

## 3. Install the optional skill

The [skill](../../antigravity/visible-terminal-bridge/SKILL.md) explains how to check the target, acquire a lease, wait for output and hand control back. For a first global installation, run this from the **source checkout**.

```powershell
$dest = Join-Path $HOME '.gemini\config\skills\visible-terminal-bridge'
if (Test-Path $dest) { throw 'Skill already exists. Review local settings before updating.' }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path .\antigravity\visible-terminal-bridge\* -Destination $dest -Recurse
Test-Path (Join-Path $dest 'SKILL.md')
```

For a project-only installation, put the same folder under `<workspace>/.agents/skills/`. To prefer VTB for authorized interactive SSH work, copy the paragraph in the [example rule](visible-terminal-bridge.example.md) into a rule file under `~/.gemini/config/rules/`.

## 4. Verify the connection

For read-only access, ask only for the session list and screen. With the writer grant, try the following check.

> Call `terminal_info`, then call `terminal_list` with `status: active`. Show the version, broker instance, granted name and demo session ID. Keep a UUID for this chat and pass it as `conversationId` on snapshot, lease, input and receipt calls. Read the demo screen. If it is available at an empty PowerShell prompt, acquire the lease, read the screen again, print `$PID`, verify the output, and release. Leave the session open.

Compare the response with the original PowerShell.

| Check | Expected result |
| --- | --- |
| `health.status` and `access.displayName` | `ready` and `antigravity` |
| `brokerInstanceId` | Same as `$info.brokerInstanceId` |
| Session UUID and printed PID | Same as `$session.id` and `$session.pid` |
| `compact` and `writeEnabled` | Truthy (`true` or `'lean'`) and `true` with the writer entry above |

The bottom row shows `AGENT antigravity` while the lease is held. Type to take over, then use `Ctrl+] g` to hand off. To require `Ctrl+] t` during agent control, set `VTB_AUTO_TAKEOVER` to `"0"` in the environment opening the view. Reload the adapter and open a new view. An existing view keeps its original setting.

## Troubleshooting

- **No server or outdated tools** — Check JSON syntax, absolute paths and the loaded server version. Verify `terminal_output` is listed. For the 0.5.0-dev.0 writer, check that `terminal_create` accepts `conversationId` and `operationId`.
- **Empty session list** — Check the instance and grant scope. A listed session can have a viewer that the agent lacks permission to inspect.
- **Need to open windows or manage sessions** — Issue a new grant with the approved permissions. Creating, opening a view and closing a session are separate operations. [Grant rules](../bridge/ACCESS.md#grant-rules)
- **Broker restarted** — Old grants and pins expire. Select a current session, generate a new entry and reload. If the host reclaims background processes, start the broker in a persistent operator terminal with `node $cli start --foreground`.

To remove access, revoke the correct principal with `node $cli revoke $grant.principalId` in the operator console, then remove just this server entry. Revocation leaves the underlying shell running.
