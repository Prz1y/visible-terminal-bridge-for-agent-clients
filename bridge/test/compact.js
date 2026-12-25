import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cliPath, cwd, isolated } from './wire.js';
import { compactResult } from '../src/compact.js';
import { TerminalSession } from '../src/session.js';

// An independent consumer reconstructs the grid from terminal coordinates.
function unpack(text, layout = {}, cols) {
  const runs = [], chars = Array.from(text);
  const spans = new Map(layout.spans?.map(span => [span.col, span]));
  const joined = new Map(layout.joined);
  let pos = 0, col = 0;
  while (col < (layout.cols ?? cols)) {
    const { col: start, count, width = 1, ...attrs } = spans.get(col) ?? {};
    const cells = [];
    do {
      const n = joined.get(col) ?? 1;
      const glyph = chars.slice(pos, pos + n).join('');
      if (layout.empty?.some(([at, length]) => col >= at && col < at + length)) {
        assert.equal(glyph, ' ');
        cells.push('');
      } else cells.push(glyph);
      pos += glyph ? n : 0;
      col += width;
    } while (count ? cells.length < count : col < (layout.cols ?? cols) && !spans.has(col));
    runs.push({ width, cells, ...attrs });
  }
  assert.equal(pos, chars.length);
  return { wrapped: layout.wrapped ?? false, runs };
}

function expand(blocks) {
  return blocks.flatMap(b => typeof b === 'string' ? [b] : b.repeat ? Array(b.repeat).fill(b.text) :
    b.values.map(value => b.prefix + value + b.suffix));
}

function restore(snapshot, base) {
  if (!snapshot.incremental) {
    const lines = snapshot.lines ?? expand(snapshot.lineBlocks);
    return Array.from({ length: snapshot.size.rows }, (_, i) => lines[i] ?? '');
  }
  assert.equal(snapshot.baseRevision, base.revision);
  const lines = base.lines.map((_, i) => base.lines[i + (snapshot.scrollUp ?? 0)] ?? '');
  for (const { row, text } of snapshot.changes) lines[row] = text;
  return lines;
}

function sameScreen(full, small, base) {
  assert.equal(small.revision, full.revision);
  assert.deepEqual(small.cursor, full.cursor);
  assert.equal(small.buffer, full.buffer);
  assert.deepEqual(small.size, full.size);
  for (const [key, value] of Object.entries(full.modes)) {
    assert.equal(small.modes[key] ?? (key === 'mouseTracking' ? 'none' : false), value);
  }
  if (full.control) {
    assert.equal(small.id, full.id);
    assert.equal(small.status, full.status);
    assert.deepEqual(small.exit ?? null, full.exit);
    assert.equal(small.private, full.private);
    assert.deepEqual({ agent: null, principalId: null, viewId: null, expiresAt: null,
      private: false, disconnected: false, ...small.control }, full.control);
  }
  if (full.incremental) {
    assert.deepEqual(small.changes, full.changes.map(({ row, text }) => ({ row, text })));
    for (const { row, text, cells } of full.changes) {
      if (cells) assert.deepEqual(unpack(text, small.layout[row], full.size.cols), cells);
    }
  } else {
    const lines = restore(small, base);
    assert.deepEqual(lines, full.lines);
    if (full.grid) {
      const changed = new Set(small.changes?.map(item => item.row));
      const grid = lines.map((text, row) => small.incremental && !changed.has(row)
        ? base.grid[row + (small.scrollUp ?? 0)] : unpack(text, small.layout[row], full.size.cols));
      assert.deepEqual(grid, full.grid);
    }
  }
}

const terminal = new TerminalSession({ name: 'compact', program: 'fixture', cols: 30, rows: 8 });
try {
  terminal.enqueueOutput('\x1b[?25l\x1b[?2004h\x1b[1;4;38;2;10;20;30;48;5;44m界Ae\u0301\x1b[0m' +
    '\x1b[14G  z  \r\n\x1b[7m   \x1b[0m\r\n' + 'ab'.repeat(19) + '\x1b[5;3H\u0301\x1b[6;1H\u0301X');
  const first = await terminal.snapshot({ structured: true });
  const small = compactResult('snapshot', first);
  sameScreen(first, small);
  assert.ok(first.grid.some(row => row.wrapped));
  assert.equal(first.lines[4], '  \u0301');
  assert.equal(first.lines[5], '\u0301X');
  assert.ok(first.grid[0].runs.some(run => run.cells.includes('e\u0301')));
  terminal.enqueueOutput('\x1b[H\x1b[31m界\x1b[0m');
  const next = await terminal.snapshot({ structured: true, since: first.revision });
  assert.ok(next.incremental && next.changes.length);
  sameScreen(next, compactResult('snapshot', next));
  assert.ok(terminal.screen(123456).lines);
  const history = [...Array(6).fill('界 repeated log line'), ...['0001', '0450', '0001', 'FAIL'].map(v =>
    'test ' + v + ' status with an exact suffix  '), 'outlier\t  ', '', ''];
  const grouped = compactResult('snapshot', { ...first, history });
  assert.deepEqual(expand(grouped.historyBlocks), history);
  terminal.display.clear();
  assert.ok(terminal.screen(first.revision).lines);
  console.log('PASS lossless styles, wide and joined glyphs, internal blanks, explicit spaces, wrapping and invalidated bases');
} finally { terminal.dispose(); }

// Unit-test compactResult('create', ...) for baseline, attached view, and attachError payloads.
{
  const baseCreate = {
    id: randomUUID(), name: 'c1', pid: 1234, program: 'node', status: 'running',
    createdAt: new Date().toISOString(), exitedAt: null, lostAt: null,
    sshConnection: 'unknown', remoteTask: 'unknown', private: false, exit: null,
    size: { cols: 100, rows: 30 },
    control: { owner: 'available', agent: null, principalId: null, generation: 0,
      expiresAt: null, viewId: null, disconnected: false, private: false },
  };
  const compactBase = compactResult('create', baseCreate);
  assert.ok(!Object.hasOwn(compactBase, 'view') && !Object.hasOwn(compactBase, 'attachError'));

  const attachedCreate = {
    ...baseCreate,
    view: {
      viewId: randomUUID(), sessionId: baseCreate.id, ownerId: randomUUID(), kind: 'window',
      state: 'attached', primary: true, readOnly: false, viewerPid: 5678,
      windowId: 'vtb-test', windowHandle: 99, windowPid: 111, autoTakeover: false,
    },
  };
  const compactAttached = compactResult('create', attachedCreate);
  assert.equal(compactAttached.view.state, 'attached');
  assert.equal(compactAttached.view.viewId, attachedCreate.view.viewId);
  assert.equal(compactAttached.view.autoTakeover, false);
  assert.equal(compactAttached.view.viewerPid, 5678);
  assert.ok(!Object.hasOwn(compactAttached.view, 'sessionId'));
  assert.ok(!Object.hasOwn(compactAttached.view, 'readOnly'));

  const failedCreate = {
    ...baseCreate,
    attachError: { code: 'LAUNCH_FAILED', message: 'Could not launch the visible terminal viewer.' },
  };
  const compactFailed = compactResult('create', failedCreate);
  assert.deepEqual(compactFailed.attachError, failedCreate.attachError);
  assert.ok(!Object.hasOwn(compactFailed, 'view'));
  console.log('PASS compact create preserves view.state and attachError cleanly');
}

// Only synthetic screens and public tool definitions go to the optional
// tokenizer. Never send credentials, lease responses or tool arguments.
const samples = {};
function sample(name, normal, compact, cli = false) {
  samples[name] = [JSON.stringify(normal, null, cli ? 2 : 0), JSON.stringify(compact)];
}

const program = [
  "process.stdin.setRawMode(true); process.stdin.setEncoding('utf8');",
  "let count = 0; const output = s => process.stdout.write(s);",
  "process.stdin.on('data', d => { for (const c of d) {",
  "if (c === 'a') output('\\r\\x1b[2KPROGRESS_' + ++count);",
  "if (c === 'b') output('\\r\\nNEXT_' + ++count);",
  "if (c === 'q') process.exit(0);",
  "} });",
  "output('\\x1b[2J\\x1b[H' + Array.from({length:29}, (_,i) =>",
  "  'job=' + i + ' read=4130MiB/s write=3512MiB/s iops=18213 errors=0\\r\\n').join('') + 'READY');",
].join('\n');

await isolated(async ({ cli, env, info, peer, hello }) => {
  const clients = [];
  async function client(...options) {
    const sdk = new Client({ name: 'compact-test', version: '1' });
    await sdk.connect(new StdioClientTransport({
      command: process.execPath, args: [cliPath, 'mcp', ...options], cwd, env,
    }));
    clients.push(sdk);
    const tools = (await sdk.listTools()).tools;
    const call = async (method, args = {}, error) => {
      const response = await sdk.callTool({ name: 'terminal_' + method, arguments: args });
      assert.equal(Boolean(response.isError), Boolean(error), method);
      const payload = JSON.parse(response.content[0].text);
      if (error) assert.equal(payload.code, error);
      return payload;
    };
    return { tools, call };
  }
  try {
    const standard = await client('--allow-write');
    const compact = await client('--compact', '--allow-write');
    const reader = await client('--compact');
    const names = c => c.tools.map(t => t.name);
    assert.equal(reader.tools.length, 10);
    assert.equal(compact.tools.length, 20);
    assert.deepEqual(names(standard), names(compact));
    assert.ok(!names(reader).includes('terminal_input'));
    const input = compact.tools.find(t => t.name === 'terminal_input');
    assert.equal(input.inputSchema.properties.lease.format, 'uuid');
    assert.equal(input.inputSchema.properties.lease.pattern, undefined);
    const invalid = await clients[1].callTool({ name: 'terminal_input', arguments: { session: 'test', lease: 'bad', text: 'x' } });
    assert.ok(invalid.isError && /uuid/i.test(invalid.content[0].text));
    sample('MCP writer tool definitions', standard.tools, compact.tools);
    const online = await compact.call('info');
    assert.ok(online.compact && online.writeEnabled);
    assert.equal(online.brokerInstanceId, info.brokerInstanceId);
    assert.equal((await reader.call('info')).writeEnabled, false);
    console.log('PASS both MCP tool sets, UUID validation, instance and write mode');

    const { id: session } = await cli('new', '--name', 'compact', '--capture-output', '--program', process.execPath, '--', '-e', program);
    const target = { session };
    assert.ok((await cli('wait', session, '--text', 'READY')).matched);
    const { lease, control: { generation } } = await compact.call('acquire', target);
    const base = await standard.call('snapshot', { session, structured: true });
    assert.equal(base.control.generation, generation);
    const mini = await compact.call('snapshot', { session, structured: true });
    sameScreen(base, mini);
    assert.ok(mini.lineBlocks);
    const captured = await reader.call('output', { session, limit: 256 });
    assert.ok(captured.text.includes('job=0') && !captured.gap);
    assert.equal(captured.capacityBytes, 16777216);
    assert.deepEqual(captured, await cli('--compact', 'output', session, '--limit', '256'));
    assert.deepEqual(await compact.call('snapshot', { session, structured: true, compact: false }), base);
    sample('MCP full structured', base, mini);
    const plain = await standard.call('snapshot', target);
    const text = await compact.call('snapshot', target);
    sameScreen(plain, text);
    sample('MCP full text', plain, text);
    sample('CLI full structured', await cli('read', session, '--structured'), await cli('--compact', 'read', session, '--structured'), true);
    const cursor = { session, since: base.revision, generation, timeoutMs: 50 };
    assert.equal((await compact.call('events', cursor)).reason, 'timeout');
    const stable = { session, since: base.revision };
    const idle = await compact.call('snapshot', stable);
    assert.deepEqual(idle.changes, []);
    sample('MCP unchanged', await standard.call('snapshot', stable), idle);
    console.log('PASS CLI and MCP full, original override, unchanged, and bounded event timeout');

    let previous = base;
    for (const [key, marker, label] of [['a', 'PROGRESS_1', 'one updated row'], ['b', 'NEXT_2', 'scroll']]) {
      const expectRevision = previous.revision;
      const request = { session, lease, generation, expectRevision, operationId: randomUUID(),
        text: key, observe: { text: marker, timeoutMs: 4000 } };
      const small = await compact.call('input', request);
      assert.equal(small.reason, 'matched');
      assert.ok(small.snapshot.incremental);
      if (key === 'b') assert.equal(small.snapshot.scrollUp, 1);
      // Exercise deduplication with a different presentation of the same
      // synthetic operation. The raw counter detects a second PTY write.
      const full = await standard.call('input', request);
      assert.equal(small.operationId, full.operationId);
      assert.equal(small.beforeRevision, expectRevision);
      sameScreen(full.snapshot, small.snapshot, previous);
      sample('MCP observe ' + label, full, small);
      const wait = { session, text: marker, afterRevision: expectRevision };
      const waited = await compact.call('wait', wait);
      assert.ok(waited.matched);
      sameScreen(full.snapshot, waited.snapshot, previous);
      const fromCli = await cli('--compact', 'wait', session, '--text', marker, '--after', String(expectRevision));
      assert.deepEqual(fromCli, waited);
      const status = await compact.call('operation_status', { session, operationId: request.operationId });
      assert.equal(status.state, 'submitted');
      if (key === 'a') {
        const event = await reader.call('events', cursor);
        const raw = await standard.call('events', cursor);
        assert.equal(event.reason, 'current');
        sameScreen(raw.snapshot, event.snapshot);
        sample('MCP changed event', raw, event);
      }
      const after = await standard.call('snapshot', { session, structured: true });
      if (key === 'b') {
        const read = { session, since: expectRevision, structured: true };
        const rich = await compact.call('snapshot', read);
        assert.equal(rich.scrollUp, 1);
        sameScreen(after, rich, previous);
        const event = await compact.call('events', { ...cursor, since: expectRevision });
        sameScreen(after, event.snapshot, previous);
        sample('MCP scrolling event', await standard.call('events', { ...cursor, since: expectRevision }), event);
      }
      previous = after;
    }
    console.log('PASS guarded observations and waits reconstruct the screen, including scrolling and deduplication');

    const stale = { session, lease, generation, expectRevision: base.revision, operationId: randomUUID(), text: 'a' };
    const rejection = await compact.call('input', stale, 'SCREEN_CHANGED');
    assert.equal(rejection.operationId, stale.operationId);
    const timed = await compact.call('wait', { session, afterRevision: previous.revision, text: 'missing', timeoutMs: 50 });
    assert.equal(timed.reason, 'timeout');
    const { grid, ...textBase } = previous;
    sameScreen(textBase, timed.snapshot, previous);
    const history = { session, history: 10, since: previous.revision };
    assert.deepEqual((await compact.call('snapshot', history)).history, (await standard.call('snapshot', history)).history);
    const page = { session, limit: 8 };
    const logs = await standard.call('logs', page);
    const slim = await compact.call('logs', page);
    assert.equal(slim.next, logs.next);
    assert.deepEqual(slim.entries.map(e => ({ ...slim.common, ...e })), logs.entries);
    sample('MCP audit page', logs, slim);
    const raw = await standard.call('replay', page);
    const replay = await compact.call('replay', page);
    assert.equal(raw.entries[0].event, 'lifecycle');
    assert.ok(raw.entries.some(entry => entry.screen));
    for (const [i, entry] of raw.entries.entries()) {
      const { screen, ...meta } = replay.entries[i];
      const { screen: original, ...expected } = entry;
      assert.deepEqual({ ...replay.common, ...meta }, expected);
      if (original) sameScreen(original, screen);
    }
    sample('MCP recording page', raw, replay);
    console.log('PASS stale input refusal, timeout, history and authorized audit and recording pages');

    const human = await peer();
    await human.call('hello', { ...hello, role: 'human' });
    const { viewId } = await human.call('attach', { session, ...base.size });
    await human.call('human-private', { viewId, active: true });
    await compact.call('snapshot', target, 'PRIVATE_SESSION');
    await reader.call('output', target, 'PRIVATE_SESSION');
    await compact.call('wait', { session, afterRevision: previous.revision, text: 'NEXT_2' }, 'PRIVATE_SESSION');
    await reader.call('events', cursor, 'PRIVATE_SESSION');
    await compact.call('input', { session, lease, generation, text: 'a' }, 'LEASE_REVOKED');
    await compact.call('input', { session, lease, generation, text: 'a', observe: {} }, 'PRIVATE_SESSION');
    await human.call('detach', { viewId });
    console.log('PASS human privacy and takeover still block agent disclosure and writing');
  } finally {
    for (const sdk of clients) await sdk.close();
  }
}, { VTB_AUDIT: '1', VTB_RECORDING: '1' });

// Verify compact MCP terminal_create with attach: true and compact: false override end-to-end.
{
  const mockHost = pathToFileURL(path.join(cwd, 'test', 'mock-view-host.mjs')).href;
  await isolated(async ({ cli, env }) => {
    const sdk = new Client({ name: 'compact-create-test', version: '1' });
    await sdk.connect(new StdioClientTransport({
      command: process.execPath, args: [cliPath, 'mcp', '--compact', '--allow-write'], cwd, env,
    }));
    try {
      const tools = (await sdk.listTools()).tools;
      const createTool = tools.find(t => t.name === 'terminal_create');
      assert.equal(createTool.inputSchema.properties.attachOptions.properties.tabOf.format, 'uuid');
      assert.equal(createTool.inputSchema.properties.attachOptions.properties.tabOf.pattern, undefined);
      const compactRes = JSON.parse((await sdk.callTool({
        name: 'terminal_create',
        arguments: { name: 'compact-attach', program: process.execPath, args: ['test/tui-fixture.js'], attach: true },
      })).content[0].text);
      assert.equal(compactRes.view?.state, 'attached');
      assert.ok(!Object.hasOwn(compactRes.view, 'sessionId'));
      const fullRes = JSON.parse((await sdk.callTool({
        name: 'terminal_create',
        arguments: { name: 'full-attach', program: process.execPath, args: ['test/tui-fixture.js'], attach: true, compact: false },
      })).content[0].text);
      assert.equal(fullRes.view?.state, 'attached');
      assert.equal(fullRes.view.sessionId, fullRes.id);
      assert.equal(fullRes.exitedAt, null);
      await cli('close', compactRes.id);
      await cli('close', fullRes.id);
      console.log('PASS compact MCP terminal_create with attach: true and compact: false override');
    } finally {
      await sdk.close();
    }
  }, { NODE_OPTIONS: '--import=' + mockHost, VTB_TEST_VIEW_MODE: 'attach' });
}

if (process.argv.includes('--measure')) {
  const code = [
    'import sys,json,tiktoken',
    'enc=tiktoken.get_encoding("o200k_base")',
    'print(tiktoken.__version__,enc.name)',
    'for key,pair in json.load(sys.stdin.buffer).items():',
    '    a,b=(len(enc.encode_ordinary(s)) for s in pair)',
    '    print(f"{key}: {a} -> {b} ({100*(1-b/a):.1f}% saved)")',
  ].join('\n');
  process.stdout.write(execFileSync(process.env.PYTHON || 'python', ['-c', code], { input: JSON.stringify(samples) }));
}
