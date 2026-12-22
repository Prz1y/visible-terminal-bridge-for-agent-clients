#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { connectBridge } from './ipc.js';
import { attachTerminal } from './attach.js';
import { BridgeError, requireValue } from './errors.js';

const HELP = `Visible Terminal Bridge (development prototype)

  start                                  Start the local broker
  new [--name NAME] [--cwd DIR] [--program FILE] [-- ARG ...]
  list                                   List sessions
  attach SESSION                         Open a human view in this terminal
  read SESSION [--since REV] [--history N]
  wait SESSION --text TEXT [--timeout MS] [--after REV]
  acquire SESSION --agent NAME           Obtain an input lease
  line SESSION --lease LEASE --text COMMAND [--expect REV]
  text SESSION --lease LEASE (--text TEXT | --stdin) [--expect REV]
  key SESSION --lease LEASE KEY... [--expect REV]
  release SESSION --lease LEASE          Release agent control
  close SESSION                          End one session explicitly
  stop                                   Stop the broker after sessions exit
  mcp [--allow-write] [--agent NAME]      Start the stdio MCP adapter

In an attached human terminal, any typed input takes control.
The bottom status bar displays the owner and available handoff shortcuts.
Ctrl+] g grants control, Ctrl+] t takes control, Ctrl+] d detaches.
Ctrl+] Ctrl+] sends a literal Ctrl+] to the underlying program.
`;

const STRING = { type: 'string' };
const BOOLEAN = { type: 'boolean' };

function argumentsFor(args, options = {}) {
  return parseArgs({ args, options, allowPositionals: true });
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

async function stdinText() {
  requireValue(!process.stdin.isTTY, 'INVALID_INPUT', 'Use a pipe for --stdin or the interactive human attachment for hidden input.');
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function call(method, params, { role = 'agent', autoStart = false, timeoutMs } = {}) {
  const client = await connectBridge({ role, autoStart });
  try {
    const result = await client.request(method, params, timeoutMs);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    client.close();
  }
}

async function main() {
  const [command = 'help', ...args] = process.argv.slice(2);
  switch (command) {
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      return;
    case 'start':
      await call('ping', {}, { role: 'control', autoStart: true });
      return;
    case 'new': {
      const { values, positionals } = argumentsFor(args, {
        name: STRING, cwd: STRING, program: STRING, cols: STRING, rows: STRING,
      });
      await call('create', { name: values.name, cwd: values.cwd || process.cwd(),
        program: values.program, args: positionals, cols: integer(values.cols, 'cols'), rows: integer(values.rows, 'rows') },
      { role: 'control', autoStart: true });
      return;
    }
    case 'list':
      await call('list', {});
      return;
    case 'read': {
      const { values, positionals } = argumentsFor(args, { since: STRING, history: STRING });
      await call('snapshot', { session: sessionArgument(positionals), since: integer(values.since, 'since'), history: integer(values.history, 'history') });
      return;
    }
    case 'wait': {
      const { values, positionals } = argumentsFor(args, { text: STRING, timeout: STRING, after: STRING });
      requireValue(values.text, 'INVALID_ARGUMENTS', 'Specify the text to wait for.');
      const timeoutMs = integer(values.timeout, 'timeout') ?? 10000;
      await call('wait', { session: sessionArgument(positionals), text: values.text,
        timeoutMs, afterRevision: integer(values.after, 'after') }, { timeoutMs: timeoutMs + 3000 });
      return;
    }
    case 'acquire': {
      const { values, positionals } = argumentsFor(args, { agent: STRING });
      requireValue(values.agent, 'INVALID_ARGUMENTS', 'Specify an agent name.');
      await call('acquire', { session: sessionArgument(positionals), agent: values.agent });
      return;
    }
    case 'release': {
      const { values, positionals } = argumentsFor(args, { lease: STRING });
      requireValue(values.lease, 'INVALID_ARGUMENTS', 'Specify the current input lease.');
      await call('release', { session: sessionArgument(positionals), lease: values.lease });
      return;
    }
    case 'line':
    case 'text':
    case 'key': {
      const { values, positionals } = argumentsFor(args, {
        lease: STRING, text: STRING, stdin: BOOLEAN, expect: STRING,
      });
      const session = command === 'key' ? positionals.shift() : sessionArgument(positionals);
      requireValue(session && values.lease, 'INVALID_ARGUMENTS', 'Specify a session and its current input lease.');
      const params = { session, lease: values.lease, expectRevision: integer(values.expect, 'expect') };
      if (command === 'key') {
        requireValue(positionals.length && values.text === undefined && !values.stdin, 'INVALID_ARGUMENTS', 'Specify one or more named keys.');
        params.keys = positionals;
      } else {
        requireValue((values.text !== undefined) !== Boolean(values.stdin) && (!values.stdin || command === 'text'),
          'INVALID_ARGUMENTS', 'Specify --text, or use --stdin with text input.');
        params[command] = values.stdin ? await stdinText() : values.text;
      }
      await call('input', params);
      return;
    }
    case 'attach': {
      const { positionals } = argumentsFor(args);
      const client = await connectBridge({ role: 'human' });
      try {
        await attachTerminal(client, sessionArgument(positionals));
      } finally {
        client.close();
      }
      return;
    }
    case 'close': {
      const { positionals } = argumentsFor(args);
      await call('close', { session: sessionArgument(positionals) }, { role: 'control' });
      return;
    }
    case 'stop':
      await call('stop', {}, { role: 'control' });
      return;
    case 'mcp': {
      const { runMcp } = await import('./mcp.js');
      await runMcp(args);
      return;
    }
    default:
      throw new BridgeError('UNKNOWN_COMMAND', `Unknown command: ${command}. Run --help for usage.`);
  }
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify({ error: {
    code: error.code || 'BRIDGE_ERROR', message: error.message || 'The terminal request failed.',
  } }));
  process.exitCode = 1;
}
