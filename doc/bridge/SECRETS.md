# Secrets and private interaction

**English** · [简体中文](SECRETS.zh-CN.md) · [Bridge guide](README.md)

Use matching protocol 3 builds. Discover `secret-status`,
`revoke-secret` and `human-private` before using these additions. The session
record adds `private` for restricted disclosure. `control.private` indicates
an active private human interaction.

## Launching a trusted program

Keep plaintext in a trusted local pipe such as `secret --stdin`. The local
operator's `secret` request takes one nonempty line of up to 8,192 UTF-8
bytes. Its only purpose is `create-env`. Registration returns a one-use
reference UUID and UTC expiry. Keep references, credentials and leases out
of diagnostics, transcripts and source control. Never place plaintext in a
command line, ordinary terminal input or MCP tool arguments.

* `principalId` defaults to the operator. Delegating to another principal
  requires that principal's `secret-use` permission and a binding to
  `name` (exact environment variable), `operationId` (create UUID), or both.
  An unbound self-registration permits one variable chosen at launch.
  `ttlMs` ranges from 1,000 to 300,000 and defaults to 300,000.
* Use structured `create` parameters with `program`, `args` and
  `envRefs: { NAME: reference }`. Supply the matching `operationId` when
  bound. It restricts reference use. On a broker advertising `create.once`,
  this ID also [deduplicates creation](INPUT.md#once-per-terminal-creation).
  Operation UUID case is immaterial. Keep the exact one-use reference.
  Windows `wsl: true` forwards the selected names with `/u` in `WSLENV`.
* All references must match before any are consumed. Using one reference
  twice in a map fails. The broker consumes them immediately before the
  launch attempt, including when native startup fails. A client timeout
  or disconnect cannot undo consumption or prove whether startup succeeded.
  A repeat of the same accepted create with its original operation ID and
  unchanged parameters retrieves the existing session while that session
  is retained, without consuming the references again. After an
  unsuccessful or uncertain launch, inspect session inventory and reference
  status before initiating a new operation.
* `revoke-secret {ref}` invalidates an unused reference. Rotation and
  revocation of a recipient invalidate its pending references. A recipient
  or local control connection can query `secret-status {ref}` for
  `available`, `revoked`, `expired`, `consumed` or `unknown` and `expiresAt`.
  The broker drops its reference to the value on use, expiry or revocation.
  Inactive status lasts five minutes. There are up to 4,096 entries per
  broker, indexed by a digest of the UUID. Restart loses these records.
  JavaScript and the OS do not guarantee physical memory erasure.

With a [grant requiring conversation IDs](ACCESS.md#shared-agent-grants), also
supply `conversationId` on `create` and keep it unchanged on retries. It is
separate from the one-use reference and creation operation ID. `envRefs`
cannot be combined with [output capture](OUTPUT.md).

The child and Windows helper inherit the login and shell environment selected
by [userEnvironment](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/v0.4.0/bridge/src/secrets.js). This includes PATH, home and profile
locations, Windows system directories, locale, temporary directories, XDG
paths, the selected VTB runtime directory and permission constraints.
Credential-file selectors, unrelated API keys, remote connection options
and recording settings are excluded. A trusted operator can set
`VTB_INHERIT_ENV` to additional comma-separated non-secret names at broker
startup. It cannot add VTB or Codex settings. Only the target program receives
the resolved reference values.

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
   human view with `private-input` permission. Send
   `human-private {viewId, active: true}`. Wait for confirmation that
   `control.private` is true and the writer is this view.
2. Enter the secret manually in that view. The viewer marks each private
   `human-input` with `private: true`. The broker rejects mismatched modes
   and other views. No automatic newline or echo-setting command is sent.
   A PTY cannot guarantee the application's echo behavior or modify the
   environment of an already-running program.
3. Keep the session private until the trusted program has finished handling
   the secret and has cleared its visible screen and scrollback. Explicitly
   confirm with `human-private {viewId, active: false}`. The broker waits
   for pending input and output, requires new program output since the last
   private input and an empty normal and alternate buffer including history.
   The normal screen must be active. Otherwise `PRIVATE_RESIDUE` keeps
   disclosure restricted. The bridge never clears the user's terminal to
   force a transition. An application can still print sensitive state later.
   When in doubt, keep the session private.
4. The human retains control after exit. Explicit handoff uses the normal
   [input rules](INPUT.md). Unexpected disconnect keeps the session private.
   The same authorized human or local control operator can recover with a
   new interactive attachment. A passive viewer cannot recover control.

Only the active private view receives frames. Public reads, history,
observation, recording and other attachments are blocked. In-flight reads
are invalidated across transitions. The cached baseline is discarded on
both boundaries. Consumers must recheck `session.canDisclose(context, viewId?)`
at delivery. For recording call `session.canDisclose()` with no audience.
Use the synchronous `privacy` event to discard stale cached content and
metadata in the UI, then resume with a full screen when permitted. Use
creation context for public, nonsecret labels only. The opted-in creation
context inventory omits all private sessions' labels. Metadata events contain
no input body or reference. Run `npm run test:secrets` for synthetic tests including
a real non-echoing PTY and a deliberately disclosing program.
