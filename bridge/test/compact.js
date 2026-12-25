import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cliPath, cwd, isolated } from './wire.js';
import { compactResult, leanResult } from '../src/compact.js';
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
  // Unit-check leanResult safety invariants and static metadata stripping.
  const leanFirst = leanResult('snapshot', first);
  assert.equal(leanFirst.id, first.id);
  assert.equal(leanFirst.revision, first.revision);
  assert.deepEqual(leanFirst.size, first.size);
  assert.deepEqual(leanFirst.cursor, first.cursor);
  assert.ok(leanFirst.modes && typeof leanFirst.modes === 'object');
  assert.equal(leanFirst.control.owner, first.control.owner);
  assert.equal(leanFirst.control.generation, first.control.generation);
  for (const dropped of ['createdAt', 'program', 'name', 'pid', 'sshConnection', 'remoteTask']) {
    assert.equal(Object.hasOwn(leanFirst, dropped), false, `lean snapshot should omit ${dropped}`);
  }
  const syntheticObserved = {
    submitted: true, session: first.id, revision: first.revision, beforeRevision: first.revision,
    operationId: randomUUID(), reason: 'matched',
    snapshot: { ...first, revision: first.revision + 2, control: { ...first.control, owner: 'agent', agent: 'test',
      principalId: randomUUID(), expiresAt: '2026-12-25T05:00:00.000Z' } },
  };
  const leanObs = leanResult('input', syntheticObserved);
  assert.equal(leanObs.session, first.id);
  assert.equal(leanObs.revision, first.revision + 2);
  assert.equal(leanObs.beforeRevision, first.revision);
  assert.equal(leanObs.reason, 'matched');
  assert.equal(leanObs.snapshot, undefined, 'lean input should flatten redundant snapshot wrapper');
  assert.equal(leanObs.control.owner, 'agent');
  assert.equal(leanObs.control.generation, first.control.generation);
  assert.equal(leanObs.control.expiresAt, '2026-12-25T05:00:00.000Z');
  assert.deepEqual(leanObs.size, first.size);
  assert.deepEqual(leanObs.cursor, first.cursor);
  assert.ok(leanObs.modes && (leanObs.lines || leanObs.lineBlocks));
  const syntheticAcquire = { session: first.id, lease: randomUUID(), control: syntheticObserved.snapshot.control };
  const leanAcq = leanResult('acquire', syntheticAcquire);
  assert.equal(leanAcq.session, first.id);
  assert.equal(leanAcq.lease, syntheticAcquire.lease);
  assert.equal(leanAcq.control.expiresAt, syntheticAcquire.control.expiresAt);
  terminal.display.clear();
  assert.ok(terminal.screen(first.revision).lines);
  console.log('PASS lossless styles, wide and joined glyphs, internal blanks, explicit spaces, wrapping and invalidated bases');
} finally { terminal.dispose(); }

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
    const instructions = sdk.getInstructions();
    const call = async (method, args = {}, error) => {
      const response = await sdk.callTool({ name: 'terminal_' + method, arguments: args });
      assert.equal(Boolean(response.isError), Boolean(error), method);
      const payload = JSON.parse(response.content[0].text);
      if (error) assert.equal(payload.code, error);
      return payload;
    };
    return { tools, instructions, call };
  }
  try {
    const standard = await client('--allow-write');
    const compact = await client('--compact', '--allow-write');
    const lean = await client('--compact=lean', '--allow-write');
    const leanAlias = await client('--lean', '--allow-write');
    const reader = await client('--compact');
    for (const c of [standard, compact, lean, leanAlias, reader]) {
      assert.ok(c.instructions && Buffer.byteLength(c.instructions, 'utf8') <= 1536);
    }
    const names = c => c.tools.map(t => t.name);
    assert.equal(reader.tools.length, 10);
    assert.equal(compact.tools.length, 20);
    assert.deepEqual(names(standard), names(compact));
    assert.deepEqual(names(standard), names(lean));
    assert.deepEqual(names(standard), names(leanAlias));
    assert.equal((await lean.call('info')).compact, 'lean');
    assert.equal((await leanAlias.call('info')).compact, 'lean');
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

    // Verify --compact=lean / --lean byte reduction (>= 40% vs raw JSON),
    // safety-critical field preservation, and exact compact:false fallback.
    const rawSnap = await standard.call('snapshot', { session });
    const leanSnap = await lean.call('snapshot', { session });
    const aliasSnap = await leanAlias.call('snapshot', { session });
    assert.deepEqual(aliasSnap, leanSnap);
    assert.equal(leanSnap.id, rawSnap.id);
    assert.equal(leanSnap.revision, rawSnap.revision);
    assert.deepEqual(leanSnap.size, rawSnap.size);
    assert.deepEqual(leanSnap.cursor, rawSnap.cursor);
    assert.ok(leanSnap.modes && typeof leanSnap.modes === 'object');
    assert.equal(leanSnap.control.owner, rawSnap.control.owner);
    assert.equal(leanSnap.control.generation, rawSnap.control.generation);
    assert.equal(leanSnap.control.expiresAt, rawSnap.control.expiresAt);
    assert.ok(leanSnap.lines || leanSnap.lineBlocks);
    for (const dropped of ['createdAt', 'program', 'name', 'pid', 'sshConnection', 'remoteTask']) {
      assert.equal(Object.hasOwn(leanSnap, dropped), false, `lean snapshot must omit ${dropped}`);
    }
    const rawSnapBytes = Buffer.byteLength(JSON.stringify(rawSnap), 'utf8');
    const leanSnapBytes = Buffer.byteLength(JSON.stringify(leanSnap), 'utf8');
    const snapSaved = 1 - leanSnapBytes / rawSnapBytes;
    assert.ok(snapSaved >= 0.4, `Expected >=40% byte reduction on lean snapshot, got ${(snapSaved * 100).toFixed(1)}% (${rawSnapBytes} -> ${leanSnapBytes})`);
    assert.deepEqual(await lean.call('snapshot', { session, structured: true, compact: false }),
      await standard.call('snapshot', { session, structured: true }));
    assert.deepEqual(await cli('--compact=lean', 'read', session), leanSnap);

    // Representative input with observe (quietMs & matched) under --compact=lean.
    const quietOp = randomUUID();
    const quietReq = { session, lease, generation, expectRevision: rawSnap.revision, operationId: quietOp,
      text: 'a', observe: { quietMs: 120, timeoutMs: 4000 } };
    const leanQuiet = await lean.call('input', quietReq);
    const rawQuiet = await standard.call('input', quietReq);
    assert.equal(leanQuiet.reason, 'quiet');
    assert.equal(leanQuiet.session, session);
    assert.equal(leanQuiet.revision, rawQuiet.snapshot.revision);
    assert.equal(leanQuiet.beforeRevision, rawSnap.revision);
    assert.equal(leanQuiet.snapshot, undefined);
    assert.equal(leanQuiet.control.owner, 'agent');
    assert.equal(leanQuiet.control.generation, generation);
    assert.equal(leanQuiet.control.expiresAt, rawQuiet.snapshot.control.expiresAt);
    assert.deepEqual(leanQuiet.size, rawQuiet.snapshot.size);
    assert.deepEqual(leanQuiet.cursor, rawQuiet.snapshot.cursor);
    assert.ok(leanQuiet.modes && (leanQuiet.changes || leanQuiet.lines || leanQuiet.lineBlocks));
    for (const dropped of ['createdAt', 'program', 'name', 'pid', 'sshConnection', 'remoteTask']) {
      assert.equal(Object.hasOwn(leanQuiet, dropped), false, `lean input must omit ${dropped}`);
    }
    const rawQuietBytes = Buffer.byteLength(JSON.stringify(rawQuiet), 'utf8');
    const leanQuietBytes = Buffer.byteLength(JSON.stringify(leanQuiet), 'utf8');
    const quietSaved = 1 - leanQuietBytes / rawQuietBytes;
    assert.ok(quietSaved >= 0.4, `Expected >=40% byte reduction on lean input(quiet), got ${(quietSaved * 100).toFixed(1)}% (${rawQuietBytes} -> ${leanQuietBytes})`);
    assert.deepEqual(await lean.call('input', { ...quietReq, compact: false }), rawQuiet);
    previous = await standard.call('snapshot', { session, structured: true });
    console.log(`PASS --compact=lean / --lean (snapshot ${(snapSaved * 100).toFixed(1)}% saved, input ${(quietSaved * 100).toFixed(1)}% saved, compact:false raw intact)`);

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
