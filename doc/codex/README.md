# Use VTB with Codex

**English** · [简体中文](README.zh-CN.md) · [Project home](../../README.md) · [Bridge guide](../bridge/README.md) · [Other agents](../AGENT-INTEGRATION.md) · [How it works](../HOW-IT-WORKS.md)

Codex can join a shared terminal through the local VTB CLI or an MCP adapter. The [Codex skill](../../codex/SKILL.md) gives it the workflow for checking a session, acquiring control, sending input and handing back to you. It can reuse the same SSH or interactive hardware console across tool calls.

## 1. Prepare a shared shell

Complete the [Windows demo](../../README.md#try-it-on-windows-11) through the handoff, leaving the demo running. Use the original operator PowerShell at the repository root for all commands below. It holds `$cli`, `$session`, `$info` and `$view`.

This guide uses **VTB 0.5.0 (Protocol 3)**. Use the skill in `codex/` and runtime in `bridge/` from the same checkout. For an existing installation, [upgrade the broker and clients together](../bridge/RELEASE.md#upgrading-to-050). The CLI examples use Node.js 24 or 26 with `--env-file` support.

## 2. Install the skill

For a first installation, copy the contents of `codex/` to the skill directory. The final file should be `skills/codex-visible-terminal/SKILL.md`. Keep `agents/`, `references/` and `scripts/` beside it.

```powershell
$base = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$dest = Join-Path $base 'skills\codex-visible-terminal'
if (Test-Path $dest) { throw 'Skill already exists. Review local settings before updating.' }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path .\codex\* -Destination $dest -Recurse
Test-Path (Join-Path $dest 'SKILL.md')
Test-Path (Join-Path $dest 'references\native-terminal.md')
```

Both checks should return `True`. If you already have the skill, compare the versions and keep your local CLI paths and instructions when updating.

## 3. Give Codex access to one session

Run this as the operator. The grant covers reading, acquiring a lease and typing in the demo session. For an authorized writer that also needs command capture or saved terminal output, add `--allow history` when issuing the grant. To let Codex open and focus its own Windows Terminal views, add `--allow open --allow focus`. Creation and closure of a session require separate permissions.

If several Codex chats share this grant, give each chat its own [conversation UUID](../bridge/INPUT.md#sharing-a-client-across-conversations). Pass `--conversation-id UUID` on `new`, `acquire`, `read`, `wait`, `line`, `text`, `key`, `renew`, `operation-status`, `release` and agent `close`. Keep the per-chat UUID out of the shared env file. You can add [`--require-conversation`](../bridge/ACCESS.md#shared-agent-grants) to the grant command before running it. Check `access.requireConversation`. Missing IDs then return `CONVERSATION_REQUIRED`. Use separate grants for independent access and revocation.

```powershell
$clientName = 'codex'
$grant = node $cli grant --role agent --name $clientName --session $session.id --allow read --allow lease --allow input | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Grant failed' }
$credential = Join-Path $info.runtimeDirectory "client-$($grant.principalId).json"
$envFile = Join-Path $info.runtimeDirectory "$clientName-$($grant.principalId).env"
$settings = @(
  ('VTB_RUNTIME_DIR="{0}"' -f $info.runtimeDirectory)
  ('VTB_CREDENTIAL_FILE="{0}"' -f $credential)
  ('VTB_BROKER_INSTANCE_ID="{0}"' -f $info.brokerInstanceId)
  'VTB_AUTO_TAKEOVER=1'
)
[IO.File]::WriteAllLines($envFile, $settings, [Text.UTF8Encoding]::new($false))
node "--env-file=$envFile" $cli --compact info
```

Check `protocol=3`, `health.status=ready`, `access.role=agent`, `access.principalId` matches `$grant.principalId`, `access.displayName=codex`, and the runtime and broker instance IDs match `$info`. Keep the env and credential files local. Never paste their contents into chat. Node preserves inherited environment values, so make sure the client's existing `VTB_*` selectors agree with the new file.

```powershell
node "--env-file=$envFile" $cli --compact list --status active
```

The list should contain the demo session. Print the discovery command and exact session UUID to give Codex.

```powershell
'node "--env-file={0}" "{1}" --compact info' -f $envFile, $cli
$session.id
```

## 4. Try a handoff

Start a Codex conversation that can load the skill. Give it the discovery command, the session UUID and the instruction below. For later conversations you can keep the command in your local Codex instructions while the grant is valid. Keep your existing permission policy.

> Use `$codex-visible-terminal` with the supplied discovery command and session UUID. Keep the same CLI prefix through `--compact` on every call. Keep one conversation UUID throughout the chat. Read the demo screen and report the current owner. If it is available at an empty PowerShell prompt, acquire with `--include-snapshot` and inspect the returned screen. Guard the input with its generation, revision and a new operation UUID. Run `Write-Output ('VTB_READY_' + $PID)`, verify the new output against the session PID, then release the lease through `--lease-stdin`. Leave the session open.

The reported PID should match `$session.pid`. The status row shows `AGENT codex` while the lease is held. By default, typing takes control from the agent. Press `Ctrl+]`, release the keys, then press `g` to hand back the current context. To require explicit takeover during agent control, set `VTB_AUTO_TAKEOVER=0` in the environment opening a new view and use `Ctrl+]` then `t`. Existing views retain their setting.

## SSH and hardware test terminals

Once connected, give Codex an authorized session UUID and task. For SSH, enter `ssh -tt user@host` in the managed shell and confirm the actual machine and current workload. For serial or BMC SOL debugging, start the external interactive console client inside that shell. Use the shared terminal for menu selections and other interactive diagnostics. You can enter sensitive prompts privately, then hand the same session back to Codex. For command receipts and continuous local logging, see the [SIT workflow](../bridge/SIT.md), [capture modes](../bridge/CLIENTS.md#capture-a-foreground-command) and [private input](../bridge/SECRETS.md).

## When something goes wrong

| Symptom | What to check |
| --- | --- |
| Skill missing | Check `$CODEX_HOME` or the default `~/.codex`. Avoid a nested `codex/codex-visible-terminal` folder. |
| `FORBIDDEN` on open, capture, logs or close | Check the demo grant. Capture and output export need `history`. Session and view management require separate permissions. See [grants and scopes](../bridge/ACCESS.md). |
| `UNSUPPORTED_VERSION` | Use matching Protocol 3 broker, CLI and viewer components. Check the configured CLI path and restart the adapter after upgrading. |
| `STALE_INSTANCE` after a restart | Identify the new broker, create or select a new session, issue a fresh grant and replace the old discovery command. |
| `RESTRICTED_PROFILE` | The current policy blocks the bridge. Keep the restriction in place and use an approved workflow. |

An authorized native Codex Desktop console fallback uses a separate console with its own state. The optional [native Windows helper](../../codex/references/native-terminal.md) uses Python and Windows console APIs and checks process identity, user, integrity level and permission profile. Follow the active Codex permission workflow.

For stdio MCP or additional agent clients, see [client options](../bridge/CLIENTS.md). To withdraw just this grant, run `node $cli revoke $grant.principalId` in the operator console while `$grant` still refers to Codex.
