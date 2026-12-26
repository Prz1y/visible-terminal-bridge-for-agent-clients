# Secrets and private interaction

**English** · [简体中文](SECRETS.zh-CN.md) · [Bridge guide](README.md)

Use matching Protocol 3 builds. Discover `secret-status`,
`revoke-secret` and `human-private` before using these operations. The
session record's `private` field indicates restricted disclosure.
`control.private` indicates an active private human interaction.

## Launching a trusted program

Pipe plaintext from a trusted local source to `vt-bridge secret --stdin`.
This operator-only request takes one nonempty line of up to 8,192 UTF-8
bytes, without NUL or embedded line breaks. Its purpose is `create-env`.
Registration returns a one-use reference UUID and UTC expiry. Keep
references, credentials and leases out of diagnostics, transcripts and
source control. Keep plaintext out of command lines, ordinary terminal
input and MCP tool arguments.

* `principalId` defaults to the operator. Delegating to another principal
  requires that principal's `secret-use` permission and a binding to
  `name` (exact environment variable), `operationId` (create UUID), or both.
  An unbound self-registration permits one variable chosen at launch.
  `ttlMs` ranges from 1,000 to 300,000 and defaults to 300,000.
  The CLI takes `--for PRINCIPAL_ID`, `--env-name NAME`,
  `--operation-id UUID` and `--ttl-ms MS`.
* Use structured `create` parameters with `program`, `args` and
  `envRefs: { NAME: reference }`. Supply the matching `operationId` when
  bound. It restricts reference use. On a broker advertising `create.once`,
  this ID also [deduplicates creation](INPUT.md#once-per-terminal-creation).
  Operation UUID case is immaterial. Keep the exact one-use reference.
  For CLI launch, pipe a JSON map of references to
  `vt-bridge new --env-refs-stdin` alongside other launch options. Windows
  `wsl: true` (CLI `--wsl`) forwards the selected names with `/u` in `WSLENV`.
* All references must match before any are consumed. Using one reference
  twice in a map fails. The broker consumes them immediately before the
  launch attempt, including when native startup fails. A client timeout
  or disconnect leaves consumption and startup outcome to be checked
  separately. A repeat of the same accepted create with its original
  operation ID and unchanged parameters retrieves the existing session
  while that session is retained and the principal has access, using
  the original receipt. After an unsuccessful or uncertain launch,
  inspect session inventory and reference status before initiating a new
  operation.
* The local operator's `revoke-secret {ref}` invalidates an unused
  reference. Rotation and revocation of a recipient invalidate its
  pending references. A recipient or local control connection can query
  `secret-status {ref}` for `available`, `revoked`, `expired`, `consumed`
  or `unknown` and `expiresAt`. For the CLI, pipe the reference to
  `vt-bridge secret-status --stdin` or `vt-bridge revoke-secret --stdin`.
  MCP provides `terminal_secret_status` for authorized reference status
  queries. The broker drops its reference to the value on use, expiry or
  revocation. Inactive status lasts five minutes. There are up to 4,096
  entries per broker, indexed by a digest of the UUID. Restart loses these
  records. JavaScript and the OS do not guarantee physical memory erasure.

With a [grant requiring conversation IDs](ACCESS.md#shared-agent-grants), also
supply `conversationId` on `create` and keep it unchanged on retries. It is
separate from the one-use reference and creation operation ID. Using `envRefs`
requires a launch with `captureOutput` disabled. [Output capture](OUTPUT.md)
and [assisted input](CLIENTS.md#command-receipts-and-guided-replies) cover
public sessions. A secret-restricted session also has recording and
[Windows PTY recovery](RECOVERY.md) disabled.

The child and Windows helper inherit the login and shell environment
selected by [userEnvironment](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/main/bridge/src/secrets.js).
This includes PATH, home and profile locations, Windows system directories,
locale, temporary directories, XDG paths, the selected VTB runtime directory
and permission constraints. Credential-file selectors, unrelated API keys,
remote connection options and recording settings are excluded. A trusted
operator can set `VTB_INHERIT_ENV` to additional comma-separated non-secret
names at broker startup. It cannot add VTB or Codex settings. Only the target program's
environment receives resolved reference values.

Sessions launched with references restrict screen access for their entire
lifetime to the recipient principal and local control role. A narrowed
connection for the recipient retains that identity. Screen recording stays
off. A program may print its own environment. Authorized readers could
see such output, including a client acting under that recipient's identity.
Only use trusted programs. Same-user and privileged processes can inspect
child state outside the bridge. These controls cannot prevent disclosure
through external programs, OS inspection or another recording tool.

## Existing shell, SSH or TUI

1. Verify the actual program and its non-echoing prompt. Use a trusted local
   human view with `private-input` permission. Press Ctrl+] then p (the
   underlying RPC is `human-private {viewId, active: true}`). If automatic
   takeover is disabled and an agent holds the lease, take control with
   Ctrl+] then t first. Wait for `PRIVATE YOU` and verify that
   `control.private` is true for the writer's view.
2. Enter the secret manually in that view. The viewer marks each private
   `human-input` with `private: true`. The broker rejects mismatched modes
   and other views. The program controls its own echo behavior. The viewer
   forwards typed input without adding a newline or changing echo. The
   program retains its existing environment.
3. Keep the session private until the trusted program has finished handling
   the secret and has cleared its visible screen and scrollback. Explicitly
   confirm with Ctrl+] then uppercase P (RPC `human-private {viewId, active: false}`).
   The broker waits for pending input and output, requires new program output
   since the last private input and an empty normal and alternate buffer
   including history. The normal screen must be active. Otherwise
   `PRIVATE_RESIDUE` keeps disclosure restricted. The bridge leaves clearing
   the application screen to the operator and program. An application can
   still print sensitive state later. When in doubt, keep the session private.
4. The human retains control after exit. Explicit handoff uses the normal
   [input rules](INPUT.md). Unexpected disconnect keeps the session private.
   The same authorized human or local control operator can recover with a
   new interactive attachment. A passive viewer remains read-only.

During interactive privacy, only the active private view receives frames.
Public reads, history, observation, recording and other attachments are
blocked. In-flight reads are invalidated across transitions. The screen
cache and enabled PTY output ring are cleared at both boundaries.
Previously saved output, audit segments and command log files remain on
disk. If an authorized command capture was already submitted when
control changes, its files may continue to grow. The adapter suppresses
output previews and file references in the old writer's returned receipt.
Consumers must recheck `session.canDisclose(context, viewId?)` at delivery.
For recording call `session.canDisclose()` with no audience.
Use the synchronous `privacy` event to discard stale cached content and
metadata in the UI, then resume with a full screen when permitted. Use
creation context for public, nonsecret labels only. The opted-in creation
context inventory omits all private sessions' labels. Metadata events
contain no input body or reference.

Guided replies stop at private or unknown prompts. For [SIT sessions](SIT.md)
using SSH, BMC SOL or a serial program, verify the external application's
echo behavior before entering a secret and use this private handoff workflow.

From the source checkout's `bridge/` directory, run `npm run test:secrets`
for synthetic tests including a real non-echoing PTY and a deliberately
disclosing program.
