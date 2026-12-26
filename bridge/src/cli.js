#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { attachTerminal } from './attach.js';
import { BridgeError, requireValue } from './errors.js';
import { uuid } from './protocol.js';

const HELP = `Visible Terminal Bridge

  --compact COMMAND ...                  Compact agent JSON (global prefix)
  info                                   Discover the broker, runtime and CLI
  start [--foreground]                   Start the local broker
  recover [OLD_SESSION_UUID]             List surviving Windows PTYs or attach as operator
  relay                                  Serve an authorized SSH stdio connection
  new [--name NAME] [--cwd DIR] [--program FILE] [--capture-output | --env-ref NAME=REF ...] [--wsl]
      [--attach [--tab-of VIEW_ID] [--read-only] [--request-id ID] | --no-attach]
      [--hold-on-exit never|onError|always]
      [--target LABEL] [--remote-task LABEL] [-- ARG ...]
                                         Optional public labels declared at creation
  grant --name NAME --role ROLE [--managed] [--require-conversation] [--allow PERMISSION]... [--session ID | --all-sessions] [--view ID | --all-views]
                                         --require-conversation enforces per-chat UUIDs on shared agent grants.
                                         --managed requires --allow and renews the grant on broker startup.
                                         Use the returned bindingFile as VTB_CREDENTIAL_FILE.
  rotate PRINCIPAL_ID                    Replace a delegated credential
  revoke PRINCIPAL_ID                    Revoke a delegated credential
  secret --stdin [--for PRINCIPAL_ID] [--env-name NAME] [--operation-id UUID] [--ttl-ms MS]
                                         Delegation requires a name or operation ID
  secret-status --stdin                  Read one reference from a pipe
  revoke-secret --stdin                  Revoke one reference supplied by pipe
  list [--status active|exited|lost|all] [--creation-context] List sessions and views (default all)
  open SESSION [--tab-of VIEW_ID] [--request-id ID] [--read-only]
  focus VIEW_ID                          Request and check foreground focus
  close-view VIEW_ID                     Detach only this viewer
  attach SESSION [--read-only]           Open a human view in this terminal
  read SESSION [--since REV] [--history N] [--structured]
  output SESSION_ID [--after OFFSET] [--limit BYTES]  Page captured PTY output (0 for metadata)
  output SESSION_ID --save FILE [--after OFFSET] [--follow] [--line-endings crlf]
                                         New local file, unchanged PTY output by default
  events SESSION [--since REV] [--generation N] [--timeout MS]
  logs SESSION_ID [--after N] [--limit N] [--recording] [--jsonl]
  wait SESSION --text TEXT [--timeout MS] [--after REV]
  acquire SESSION --agent NAME [--ttl-ms MS] [--include-snapshot [--history N]]
  renew SESSION --lease-stdin --generation N [--ttl-ms MS]
  operation-status SESSION_ID --operation-id UUID
  line SESSION --lease LEASE --text COMMAND [--expect REV] [--capture bash|ssh-bash|powershell|cmd]
  text SESSION --lease LEASE (--text TEXT | --stdin) [--expect REV]
  key SESSION --lease LEASE KEY... [--expect REV]
  release SESSION --lease LEASE          Release agent control
  close SESSION                          Local operator close
  close SESSION_ID --confirm --stdin     Delegated agent close with piped lease
  forget SESSION_ID                      Discard one exited or lost session and screen
  stop                                   Stop the broker after sessions exit
  mcp [--compact] [--allow-write] [--auto-attach] [--agent NAME] [--default-cwd DIR]
                                         Start the stdio MCP adapter

Use --lease-stdin instead of --lease for piped leases. Input accepts
--generation N and --operation-id UUID. Save the UUID before submitting.
Set --conversation-id UUID or VTB_CONVERSATION_ID for one conversation.
Use that same ID for new, acquire, read, wait, line/text/key, operation-status,
renew, release and agent close. Never share a conversation ID across chats.
Use new --operation-id UUID to deduplicate creation. Reuse it only for the
same request. --env-refs-stdin takes one JSON map of references.
Read after each acquisition and check unfinished edits before writing.
line, text and key optionally observe output after submission:
  [--observe | --until TEXT [--settle-quiet-ms MS] | --quiet MS | --until-exit] [--timeout MS]
For --capture use an exact UUID, lease, generation, operation ID and inspected --expect.
Use only non-secret foreground commands with history permission. ssh-bash also
requires the approved VTB_CAPTURE_SSH_HOST for SFTP. Verify exitCode/succeeded
and logsComplete separately. Never resend on timeout without checking.
Use one-use references only for authorized launch, status or revocation.
Keep credentials out of command arguments.

Use --read-only to watch without input or shared resize permission.
Set VTB_RECOVERY_MS=300000 before starting the Windows broker to allow
five minutes for an operator to reclaim a surviving non-secret terminal.
VTB_AUTO_ATTACH=1 enables visible window attachment on new and mcp.
VTB_AUTO_TAKEOVER=0 requires Ctrl+] t during an agent lease only.
The default (1) lets ordinary human input take over immediately.
Ctrl+] g hands off the current input context, t takes control, d detaches.
Ctrl+] c freezes for host selection/copy, u/j page up/down, l returns live.
Ctrl+] p starts private input, P requests safe disclosure again.
Ctrl+] Ctrl+] sends a literal Ctrl+] to the underlying program.
`;

const STRING = { type: 'string' };
const BOOLEAN = { type: 'boolean' };
// Only parse this global option before the command. A program argument,
// terminal key or literal text named "--compact" must never be consumed.
const compact = process.argv[2] === '--compact';

function argumentsFor(args, options = {}) {
  return parseArgs({ args, options, allowPositionals: true });
}

function conversationArgs(args, options) {
  const parsed = argumentsFor(args, { ...options, 'conversation-id': STRING });
  const id = parsed.values['conversation-id'] ?? process.env.VTB_CONVERSATION_ID;
  requireValue(id === undefined || uuid.safeParse(id).success,
    'INVALID_ARGUMENTS', 'Use a UUID for the conversation ID.');
  return { ...parsed, conversationId: id };
}

function sessionArgument(positionals) {
  requireValue(positionals.length === 1 && positionals[0], 'INVALID_ARGUMENTS', 'Specify exactly one terminal session.');
  return positionals[0];
}

function integer(value, label) {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  requireValue(Number.isSafeInteger(parsed) && parsed >= 0, 'INVALID_ARGUMENTS', `${label} must be a nonnegative integer.`);
  return parsed;
}

async function stdinText(limit = Infinity) {
  requireValue(!process.stdin.isTTY, 'INVALID_INPUT', 'Use a pipe for --stdin or the interactive human attachment for hidden input.');
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
    requireValue(text.length <= limit, 'INVALID_INPUT', 'Input exceeds the size limit.');
  }
  return text;
}

async function getLease(values) {
  requireValue(Boolean(values.lease) !== Boolean(values['lease-stdin']) && !(values['lease-stdin'] && values.stdin),
    'INVALID_ARGUMENTS', 'Specify one lease source. Only one field can use stdin.');
  return values.lease || (await stdinText(64)).trim();
}

async function call(method, params, options = {}) {
  const { invoke } = await import('./adapter.js');
  const result = await invoke(method, params, { ...options, compact: compact && !options.jsonl });
  if (options.jsonl) {
    for (const entry of result.entries) console.log(JSON.stringify(entry));
    const { entries, ...page } = result;
    console.error(JSON.stringify(page));
  } else console.log(JSON.stringify(result, null, compact ? 0 : 2));
}

async function main() {
  const [command = 'help', ...args] = process.argv.slice(compact ? 3 : 2);
  switch (command) {
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      return;
    case 'relay': {
      requireValue(!args.length, 'INVALID_ARGUMENTS', 'The SSH relay takes no arguments.');
      const { runRelay } = await import('./ipc.js');
      await runRelay();
      return;
    }
    case 'info': {
      await call('info', {});
      return;
    }
    case 'recover': {
      requireValue(args.length <= 1, 'INVALID_ARGUMENTS', 'Use recover [OLD_SESSION_UUID].');
      const { recover } = await import('./recovery.js');
      await recover(args[0]);
      return;
    }
    case 'start': {
      const { values } = argumentsFor(args, { foreground: BOOLEAN });
      if (values.foreground) {
        const { discoverBridge, requireLocalOperator } = await import('./ipc.js');
        requireLocalOperator();
        requireValue(!(await discoverBridge()).brokerRunning, 'BROKER_RUNNING', 'A broker is already running.');
        await import('./broker.js');
        await call('ping', {}, { role: 'control' });
      } else await call('ping', {}, { role: 'control', autoStart: true });
      return;
    }
    case 'grant': {
      const many = { ...STRING, multiple: true };
      const { values, positionals } = argumentsFor(args, {
        name: STRING, role: STRING, allow: many, session: many, view: many, managed: BOOLEAN,
        'all-sessions': BOOLEAN, 'all-views': BOOLEAN, 'require-conversation': BOOLEAN,
      });
      requireValue(!positionals.length && values.name && values.role &&
        !(values.session && values['all-sessions']) && !(values.view && values['all-views']),
      'INVALID_ARGUMENTS', 'Specify a name, role and unambiguous scope.');
      if (values.managed) {
        const { requireLocalOperator } = await import('./ipc.js');
        requireLocalOperator();
        requireValue(values.allow?.length, 'INVALID_ARGUMENTS', 'Specify --allow for a managed grant.');
      }
      await call('grant', {
        managed: values.managed, requireConversation: values['require-conversation'],
        displayName: values.name, role: values.role, permissions: values.allow ?? ['read'],
        sessions: values['all-sessions'] ? '*' : values.session ?? [],
        views: values['all-views'] ? '*' : values.view ?? [],
      });
      return;
    }
    case 'rotate':
    case 'revoke': {
      const { positionals } = argumentsFor(args);
      requireValue(positionals.length === 1, 'INVALID_ARGUMENTS', 'Specify one principal ID.');
      await call(command, { principalId: positionals[0] });
      return;
    }
    case 'secret': {
      const { values, positionals } = argumentsFor(args, {
        stdin: BOOLEAN, for: STRING, 'env-name': STRING, 'operation-id': STRING, 'ttl-ms': STRING,
      });
      requireValue(values.stdin && !positionals.length, 'INVALID_ARGUMENTS', 'Pipe the value to secret --stdin.');
      const value = (await stdinText(8194)).replace(/\r?\n$/, '');
      await call('secret', { value, principalId: values.for, name: values['env-name'],
        operationId: values['operation-id'], ttlMs: integer(values['ttl-ms'], 'ttl-ms') },
      { role: 'control', autoStart: true });
      return;
    }
    case 'secret-status':
    case 'revoke-secret': {
      const { values, positionals } = argumentsFor(args, { stdin: BOOLEAN });
      requireValue(values.stdin && !positionals.length, 'INVALID_ARGUMENTS', 'Pipe the reference to --stdin.');
      await call(command, { ref: (await stdinText(64)).trim() });
      return;
    }
    case 'new': {
      const { values, positionals, conversationId } = conversationArgs(args, {
        name: STRING, cwd: STRING, program: STRING, cols: STRING, rows: STRING,
        'env-ref': { ...STRING, multiple: true }, wsl: BOOLEAN, 'env-refs-stdin': BOOLEAN, 'operation-id': STRING,
        'capture-output': BOOLEAN, attach: BOOLEAN, 'no-attach': BOOLEAN,
        'tab-of': STRING, 'read-only': BOOLEAN, 'request-id': STRING, 'hold-on-exit': STRING,
        target: STRING, 'remote-task': STRING,
      });
      requireValue(!(values.attach && values['no-attach']), 'INVALID_ARGUMENTS', 'Do not combine --attach and --no-attach.');
      requireValue(values['hold-on-exit'] === undefined || ['never', 'onError', 'always'].includes(values['hold-on-exit']),
        'INVALID_ARGUMENTS', 'Use --hold-on-exit never, onError, or always.');
      const { autoAttachEnv } = await import('./adapter.js');
      const attach = values.attach ? true : values['no-attach'] ? false : autoAttachEnv();
      const attachOptions = {
        tabOf: values['tab-of'], readOnly: values['read-only'], requestId: values['request-id'],
      };
      const hasOptions = Object.values(attachOptions).some(value => value !== undefined);
      requireValue(attach || !hasOptions, 'INVALID_ARGUMENTS', 'Use --tab-of, --read-only and --request-id with attachment enabled.');
      const envRefs = Object.create(null);
      if (values['env-refs-stdin']) {
        requireValue(!values['env-ref'], 'INVALID_ARGUMENTS', 'Choose one reference source.');
        const refs = JSON.parse(await stdinText(65536));
        requireValue(refs && typeof refs === 'object' && !Array.isArray(refs), 'INVALID_ENV', 'Expected a reference map.');
        Object.assign(envRefs, refs);
      }
      for (const pair of values['env-ref'] || []) {
        const [key, ref, extra] = pair.split('=');
        requireValue(key && ref && extra === undefined && !Object.hasOwn(envRefs, key),
          'INVALID_ENV', 'Specify each --env-ref NAME=REF once.');
        envRefs[key] = ref;
      }
      const creationContext = values.target !== undefined || values['remote-task'] !== undefined
        ? { target: values.target, remoteTask: values['remote-task'] } : undefined;
      await call('create', { name: values.name, conversationId, cwd: values.cwd || (process.env.VTB_SSH_HOST ? undefined : process.cwd()),
        envRefs: Object.keys(envRefs).length ? envRefs : undefined, wsl: values.wsl,
        operationId: values['operation-id'], program: values.program, args: positionals, captureOutput: values['capture-output'],
        creationContext, holdOnExit: values['hold-on-exit'], cols: integer(values.cols, 'cols'), rows: integer(values.rows, 'rows'),
        ...(attach && { attach: true }), ...(hasOptions && { attachOptions }) },
      { autoStart: true });
      return;
    }
    case 'list': {
      const { values } = argumentsFor(args, { status: STRING, 'creation-context': BOOLEAN });
      await call('list', { status: values.status, creationContext: values['creation-context'] || undefined });
      return;
    }
    case 'open': {
      const { values, positionals } = argumentsFor(args, { 'tab-of': STRING, 'request-id': STRING, 'read-only': BOOLEAN });
      await call('open', { session: sessionArgument(positionals), tabOf: values['tab-of'], requestId: values['request-id'],
        readOnly: values['read-only'] });
      return;
    }
    case 'focus':
    case 'close-view': {
      const { positionals } = argumentsFor(args);
      requireValue(positionals.length === 1, 'INVALID_ARGUMENTS', 'Specify one view ID.');
      await call(command, { viewId: positionals[0] });
      return;
    }
    case 'read': {
      const { values, positionals, conversationId } = conversationArgs(args, { since: STRING, history: STRING, structured: BOOLEAN });
      await call('snapshot', { session: sessionArgument(positionals), conversationId, since: integer(values.since, 'since'),
        history: integer(values.history, 'history'), structured: values.structured });
      return;
    }
    case 'output': {
      const { values, positionals } = argumentsFor(args, {
        after: STRING, limit: STRING, save: STRING, follow: BOOLEAN, 'line-endings': STRING,
      });
      const session = sessionArgument(positionals);
      const after = integer(values.after, 'after');
      if (values.save !== undefined) {
        requireValue(values.save && values.limit === undefined, 'INVALID_ARGUMENTS', 'Use --save FILE without --limit.');
        const { saveOutput } = await import('./adapter.js');
        const receipt = await saveOutput(session, values.save, after, values.follow, values['line-endings']);
        console.log(JSON.stringify(receipt));
        if (values.follow && receipt.status === 'lost') {
          throw new BridgeError('SESSION_LOST', 'The PTY was lost. The saved prefix is not proof of a complete log.');
        }
      } else {
        requireValue(!values.follow, 'INVALID_ARGUMENTS', 'Use --follow with --save FILE.');
        requireValue(values['line-endings'] === undefined, 'INVALID_ARGUMENTS', 'Use --line-endings crlf with --save FILE.');
        await call('output', { session, after, limit: integer(values.limit, 'limit') }, { exact: true });
      }
      return;
    }
    case 'events': {
      const { values, positionals } = argumentsFor(args, { since: STRING, timeout: STRING, generation: STRING });
      await call('events', { session: sessionArgument(positionals), since: integer(values.since, 'since'),
        generation: integer(values.generation, 'generation'), timeoutMs: integer(values.timeout, 'timeout') });
      return;
    }
    case 'logs': {
      const { values, positionals } = argumentsFor(args, { after: STRING, limit: STRING, recording: BOOLEAN, jsonl: BOOLEAN });
      await call(command, { session: sessionArgument(positionals), after: integer(values.after, 'after'),
        limit: integer(values.limit, 'limit'), recording: values.recording }, { jsonl: values.jsonl });
      return;
    }
    case 'operation-status': {
      const { values, positionals, conversationId } = conversationArgs(args, { 'operation-id': STRING });
      await call(command, { session: sessionArgument(positionals), conversationId, operationId: values['operation-id'] });
      return;
    }
    case 'wait': {
      const { values, positionals, conversationId } = conversationArgs(args, { text: STRING, timeout: STRING, after: STRING });
      requireValue(values.text, 'INVALID_ARGUMENTS', 'Specify the text to wait for.');
      const timeoutMs = integer(values.timeout, 'timeout') ?? 10000;
      await call('wait', { session: sessionArgument(positionals), conversationId, text: values.text,
        timeoutMs, afterRevision: integer(values.after, 'after') }, { timeoutMs: timeoutMs + 3000 });
      return;
    }
    case 'acquire': {
      const { values, positionals, conversationId } = conversationArgs(args, {
        agent: STRING, 'ttl-ms': STRING, 'include-snapshot': BOOLEAN, history: STRING,
      });
      requireValue(values.agent, 'INVALID_ARGUMENTS', 'Specify an agent name.');
      const history = integer(values.history, 'history');
      requireValue(history === undefined || values['include-snapshot'],
        'INVALID_ARGUMENTS', 'Use --include-snapshot with --history.');
      await call('acquire', { session: sessionArgument(positionals), conversationId, agent: values.agent,
        ttlMs: integer(values['ttl-ms'], 'ttl-ms'), includeSnapshot: values['include-snapshot'], history });
      return;
    }
    case 'renew': {
      const { values, positionals, conversationId } = conversationArgs(args, {
        lease: STRING, 'lease-stdin': BOOLEAN, generation: STRING, 'ttl-ms': STRING,
      });
      await call(command, { session: sessionArgument(positionals), conversationId, lease: await getLease(values),
        generation: integer(values.generation, 'generation'), ttlMs: integer(values['ttl-ms'], 'ttl-ms') });
      return;
    }
    case 'release': {
      const { values, positionals, conversationId } = conversationArgs(args, { lease: STRING, 'lease-stdin': BOOLEAN });
      await call('release', { session: sessionArgument(positionals), conversationId, lease: await getLease(values) });
      return;
    }
    case 'line':
    case 'text':
    case 'key': {
      const { values, positionals, conversationId } = conversationArgs(args, {
        lease: STRING, text: STRING, stdin: BOOLEAN, expect: STRING,
        'lease-stdin': BOOLEAN, generation: STRING, 'operation-id': STRING,
        observe: BOOLEAN, until: STRING, quiet: STRING, 'until-exit': BOOLEAN, timeout: STRING,
        'settle-quiet-ms': STRING, capture: STRING,
      });
      const session = command === 'key' ? positionals.shift() : sessionArgument(positionals);
      requireValue(session, 'INVALID_ARGUMENTS', 'Specify a session.');
      const params = { session, conversationId, lease: await getLease(values), expectRevision: integer(values.expect, 'expect'),
        generation: integer(values.generation, 'generation'), operationId: values['operation-id'] };
      if (command === 'key') {
        requireValue(positionals.length && values.text === undefined && !values.stdin, 'INVALID_ARGUMENTS', 'Specify one or more named keys.');
        params.keys = positionals;
      } else {
        requireValue((values.text !== undefined) !== Boolean(values.stdin) && (!values.stdin || command === 'text'),
          'INVALID_ARGUMENTS', 'Specify --text, or use --stdin with text input.');
        params[command] = values.stdin ? await stdinText() : values.text;
      }
      const settleQuietMs = integer(values['settle-quiet-ms'], 'settle-quiet-ms');
      requireValue(settleQuietMs === undefined || values.until !== undefined,
        'INVALID_ARGUMENTS', 'Use --settle-quiet-ms with --until TEXT.');
      if (values.capture !== undefined) {
        requireValue(command === 'line' && values.capture && !values.observe && !values['until-exit'] &&
          values.until === undefined && values.quiet === undefined,
        'INVALID_ARGUMENTS', 'Use --capture only with a line and optional --timeout.');
        params.capture = values.capture;
      }
      const observing = params.capture || values.observe || values['until-exit'] || values.until !== undefined || values.quiet !== undefined;
      requireValue(observing || values.timeout === undefined, 'INVALID_ARGUMENTS', 'Specify an observation mode with --timeout.');
      if (observing) {
        params.observe = { text: values.until, quietMs: integer(values.quiet, 'quiet'), exit: values['until-exit'],
          settleQuietMs,
          timeoutMs: integer(values.timeout, 'timeout') ?? 10000 };
      }
      await call('input', params, { timeoutMs: observing ? params.observe.timeoutMs + 3000 : undefined });
      return;
    }
    case 'attach': {
      const { values, positionals } = argumentsFor(args, {
        'view-id': STRING, 'runtime-dir': STRING, 'broker-instance': STRING, 'read-only': BOOLEAN,
      });
      // WT can construct a fresh environment. Select the launching instance
      // before ipc.js resolves any paths or reads a registration.
      if (values['runtime-dir']) process.env.VTB_RUNTIME_DIR = values['runtime-dir'];
      if (values['broker-instance']) process.env.VTB_BROKER_INSTANCE_ID = values['broker-instance'];
      const { connectBridge, resolveSession } = await import('./ipc.js');
      const client = await connectBridge({ role: values['read-only'] ? 'observer' : undefined });
      try {
        await attachTerminal(client, await resolveSession(client, sessionArgument(positionals)), values['view-id']);
      } finally {
        client.close();
      }
      return;
    }
    case 'close': {
      const { values, positionals, conversationId } = conversationArgs(args, { confirm: BOOLEAN, stdin: BOOLEAN });
      const session = sessionArgument(positionals);
      if (values.confirm || values.stdin) {
        requireValue(values.confirm && values.stdin &&
          (process.env.VTB_CREDENTIAL_FILE !== undefined || process.env.VTB_SSH_HOST !== undefined),
          'INVALID_ARGUMENTS', 'Delegated close requires --confirm and a piped lease.');
        const lease = (await stdinText(64)).trim();
        await call('close', { session, conversationId, confirm: true, lease }, { role: 'agent', exact: true });
      } else await call('close', { session, conversationId });
      return;
    }
    case 'forget': {
      const { positionals } = argumentsFor(args);
      await call(command, { session: sessionArgument(positionals) });
      return;
    }
    case 'stop':
      await call('stop', {}, { role: 'control' });
      return;
    case 'mcp': {
      const { runMcp } = await import('./mcp.js');
      await runMcp(compact ? ['--compact', ...args] : args);
      return;
    }
    default:
      throw new BridgeError('UNKNOWN_COMMAND', 'Unknown command. Run --help for usage.');
  }
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify({ error: {
    code: error.code || 'BRIDGE_ERROR', message: error instanceof BridgeError ? error.message : 'The terminal request failed.',
  } }));
  process.exitCode = 1;
}
