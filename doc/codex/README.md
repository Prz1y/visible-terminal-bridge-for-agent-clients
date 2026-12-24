# Use VTB with Codex

**English** · [简体中文](README.zh-CN.md) · [Project home](../../README.md) · [Bridge guide](../bridge/README.md) · [Other agents](../AGENT-INTEGRATION.md) · [How it works](../HOW-IT-WORKS.md)

The [Codex skill](../../codex/SKILL.md) tells Codex how to join a terminal you can see. The broker keeps the shell running when a viewer detaches. Codex can use the CLI directly. MCP is optional.

## 1. Prepare a shared shell

Complete the [Windows demo](../../README.md#try-it-on-windows-11) through the handoff, leaving the demo running. Use the original operator PowerShell at the repository root for all commands below. It holds `$cli`, `$session` and `$info`.

For 0.3.1 RC.1 use the `dev` checkout. For stable 0.3.0 use its [source ZIP](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.3.0) for the skill files. The npm package contains the bridge runtime. The examples below use Node.js 24 or 26 with `--env-file` support.

## 2. Install the skill

For a first installation, copy the **contents** of `codex/` to the skill directory. The final file should be `skills/codex-visible-terminal/SKILL.md`. Keep `agents/`, `references/` and `scripts/` beside it.

```powershell
$base = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$dest = Join-Path $base 'skills\codex-visible-terminal'
if (Test-Path $dest) { throw 'Skill already exists. Review local settings before updating.' }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path .\codex\* -Destination $dest -Recurse
Test-Path (Join-Path $dest 'SKILL.md')
Test-Path (Join-Path $dest 'references\native-terminal.md')
```

Both checks should return `True`. If you already have the skill, compare it with this directory and keep any local CLI paths and instructions when updating.

## 3. Give Codex access to one session

Run this as the operator. It allows Codex to read the demo, acquire a lease and type. It cannot create or close sessions with this grant. To let Codex open and focus Windows Terminal views, add `--allow open --allow focus` to the `grant` command.

If several Codex chats share this grant, give each chat its own [conversation UUID](../bridge/INPUT.md#sharing-a-client-across-conversations). Pass `--conversation-id UUID` on `new` when supported, `acquire`, `read`, `wait`, `line`, `text`, `key`, `renew`, `operation-status`, `release` and agent `close`. Keep the UUID out of the shared env file. On matching 0.3.1 RC.1 builds you can add [`--require-conversation`](../bridge/ACCESS.md#shared-agent-grants) to the grant **before running the block**. Check `access.requireConversation`. Missing IDs then return `CONVERSATION_REQUIRED`. Use separate grants for independent access and revocation.

```powershell
$clientName = 'codex'
$grant = node $cli grant --role agent --name $clientName --session $session.id --allow read --allow lease --allow input | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Grant failed' }
$credential = Join-Path $info.runtimeDirectory "client-$($grant.principalId).json"
$envFile = Join-Path $info.runtimeDirectory "$clientName-$($grant.principalId).env"
$settings = @(
  "VTB_RUNTIME_DIR=$($info.runtimeDirectory)"
  "VTB_CREDENTIAL_FILE=$credential"
  "VTB_BROKER_INSTANCE_ID=$($info.brokerInstanceId)"
  'VTB_AUTO_TAKEOVER=1'
)
[IO.File]::WriteAllLines($envFile, $settings, [Text.UTF8Encoding]::new($false))
node "--env-file=$envFile" $cli --compact info
```

Check `health.status` is `ready`, `access.role` is `agent`, `access.displayName` is `codex` and `brokerInstanceId` matches `$info.brokerInstanceId`. The env file points to the credential. Keep both files local. Never paste their contents into chat.

```powershell
node "--env-file=$envFile" $cli --compact list --status active
```

The list should contain the demo session. Print the exact discovery command for your machine.

```powershell
'node "--env-file={0}" "{1}" --compact info' -f $envFile, $cli
```

## 4. Try a handoff

Start a Codex conversation that can load the skill. Give it the discovery **command** printed above and the following instruction. For later conversations you can keep that command in your local Codex instructions while the grant is valid. Keep your existing permission policy.

> Use `$codex-visible-terminal` with the supplied command. Keep the same Node options and CLI for every call. Keep one UUID for this chat and pass it with `--conversation-id` on reads and lease-related calls. Find the existing `demo` session, read its screen, and tell me who has control. If it is available and at a clean PowerShell prompt, acquire a lease, read the screen again, print `$PID` and release. Leave the session open.

The reported PID should match `$session.pid`. For a longer task, typing normally takes control from the agent. Press `Ctrl+] g` to hand off. To require `Ctrl+] t` during agent control, set `VTB_AUTO_TAKEOVER=0` in the environment used to **open the view**. It does not change an already attached viewer.

## When something goes wrong

| Symptom | What to check |
| --- | --- |
| Skill missing | Check `$CODEX_HOME` or the default `~/.codex`. Avoid a nested `codex/codex-visible-terminal` folder. |
| `FORBIDDEN` on open, logs or close | The demo grant intentionally excludes those operations. Review [grants and scopes](../bridge/ACCESS.md) before adding permissions. |
| `STALE_INSTANCE` after a restart | Identify the new broker, create or select a new session, issue a fresh grant and replace the old discovery command. |
| `RESTRICTED_PROFILE` | The current policy blocks the bridge. Keep the restriction in place and use an approved workflow. |

The optional [native Windows helper](../../codex/references/native-terminal.md) uses Python and Windows console APIs for an existing Codex Desktop console. That console has its own state. The helper checks process identity, user, integrity level and permission profile. It does not migrate the console into VTB or override a bridge denial.

For stdio MCP or additional agent clients, see [client options](../bridge/CLIENTS.md). To withdraw just this grant, run `node $cli revoke $grant.principalId` in the operator console while `$grant` still refers to Codex.
