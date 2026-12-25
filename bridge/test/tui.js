// Run unit checks on vtbtui state/layout and the public entry point in a second PTY.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import xterm from '@xterm/headless';
import { BridgeError } from '../src/errors.js';
import { rolePermissions } from '../src/protocol.js';
import { startPty } from '../src/pty.js';
import { browse, layout, runTui } from '../src/tui.js';
import { cwd, isolated } from './wire.js';

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function makeSession(overrides = {}) {
  return {
    id: randomUUID(),
    name: 'alpha-session',
    pid: 1234,
    program: 'powershell.exe',
    status: 'running',
    createdAt: '2026-01-02T03:04:00.000Z',
    exitedAt: null,
    lostAt: null,
    sshConnection: 'unknown',
    remoteTask: 'unknown',
    private: false,
    exit: null,
    size: { cols: 100, rows: 30 },
    control: {
      owner: 'available', agent: null, principalId: null, generation: 1,
      expiresAt: null, viewId: null, disconnected: false, private: false,
    },
    viewerCount: 0,
    views: [],
    createdBy: { principalId: randomUUID(), displayName: 'Local operator', role: 'control' },
    captureOutput: false,
    ...overrides,
  };
}

function makeSnapshot(session, revision, text) {
  return {
    ...session,
    revision,
    incremental: false,
    buffer: 'normal',
    cursor: { col: 0, row: 0, visible: true },
    modes: {
      applicationCursorKeys: false, applicationKeypad: false, bracketedPaste: false,
      sendFocus: false, mouseTracking: 'none', sgrMouse: false,
    },
    lines: [text],
    grid: [{ wrapped: false, runs: [{ width: 1, cells: [...text] }] }],
  };
}

function makeTty(cols = 100, rows = 24) {
  const input = Object.assign(new EventEmitter(), {
    isTTY: true, isRaw: false, setRawMode(v) { this.isRaw = v; }, setEncoding() {}, resume() {}, pause() {},
  });
  let raw = '';
  const output = Object.assign(new EventEmitter(), {
    isTTY: true, columns: cols, rows, write(chunk) { raw += chunk; },
  });
  return { input, output, written: () => stripAnsi(raw) };
}

// 1. Narrow terminal Status visibility & Details layout below height 12.
{
  const s1 = makeSession({ name: 'very-long-session-name-here', status: 'running' });
  const s2 = makeSession({ name: 'second-session', status: 'exited' });
  const footer = 'Up/Down   Enter Attach   V Watch   N New   D Details   / Find   K Kill   F Forget   Q Quit';
  for (const width of [64, 58, 50, 40, 30]) {
    const rows = layout({ items: [s1, s2], index: 0, details: false, footer, message: '', query: '', width, height: 16 });
    const plain = rows.map(stripAnsi).join('\n');
    assert.ok(plain.includes('Status'), `Status header clipped at width ${width}:\n${plain}`);
    assert.ok(plain.includes('running'), `running status clipped at width ${width}:\n${plain}`);
    assert.ok(plain.includes('exited'), `exited status clipped at width ${width}:\n${plain}`);
  }
  for (const height of [11, 10, 8, 5, 4]) {
    const rows = layout({ items: [s1, s2], index: 0, details: true, footer, message: '', query: '', width: 80, height });
    assert.equal(rows.length, height, `layout height mismatch at height ${height}`);
    const bodyPlain = rows.slice(0, -1).map(r => stripAnsi(r ?? '')).join('\n');
    if (height >= 10) {
      assert.ok(bodyPlain.includes('Details') && bodyPlain.includes(s1.id) && bodyPlain.includes('Size'),
        `Details incomplete at height ${height}:\n${bodyPlain}`);
    } else if (height >= 6) {
      assert.ok(bodyPlain.includes('Details') && bodyPlain.includes(s1.id), `Details header/id missing at height ${height}:\n${bodyPlain}`);
    } else {
      assert.ok(!bodyPlain.includes('Details'), `Orphaned Details header at height ${height}:\n${bodyPlain}`);
    }
  }
  console.log('PASS narrow terminal Status layout and short Details layout guards');
}

// 2. Delta miss immediate resync + event row guard + subscribe backoff & message preservation + F forget + O dedup.
{
  const s1 = makeSession({ name: 'alpha', status: 'running' });
  const s2 = makeSession({ name: 'beta', status: 'exited' });
  let sessions = [s1, s2];
  let clock = 1000;
  let subscribeCalls = 0;
  let subscribeMode = 'ok';
  const calls = [];
  const client = Object.assign(new EventEmitter(), {
    hello: {
      brokerInstanceId: randomUUID(),
      capabilities: ['list', 'subscribe', 'unsubscribe', 'open', 'close', 'forget', 'create'],
      access: { principalId: randomUUID(), displayName: 'Local operator', role: 'control', permissions: rolePermissions.control },
    },
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'list') return sessions.map(s => ({ ...s, control: { ...s.control } }));
      if (method === 'subscribe') {
        subscribeCalls++;
        if (subscribeMode === 'fail') throw new BridgeError('PREVIEW_FAIL', 'boom');
        return { subscriptionId: 'sub-' + subscribeCalls, snapshot: makeSnapshot(s1, subscribeCalls === 1 ? 1 : 5, 'FRAME_' + subscribeCalls) };
      }
      if (method === 'unsubscribe') return { unsubscribed: true };
      if (method === 'open') return { viewId: randomUUID(), state: 'attached' };
      if (method === 'forget') {
        sessions = sessions.filter(s => s.id !== params.session);
        return { session: params.session, forgotten: true };
      }
      throw new BridgeError('UNEXPECTED', method);
    },
  });

  const { input, output, written } = makeTty(90, 24);
  const done = browse(client, { query: '' }, {
    input, output, now: () => clock, baseBackoffMs: 2000, maxBackoffMs: 10000,
    openDedupMs: 3000, pollMs: 60000, platform: 'win32',
  });

  // Wait for initial list + subscribe
  for (let i = 0; i < 20 && subscribeCalls < 1; i++) await delay(10);
  assert.equal(subscribeCalls, 1);
  assert.ok(written().includes('FRAME_1'));

  // Emit delta miss (baseRevision 99 !== 1): should immediately re-subscribe without waiting 60s poll!
  client.emit('event', {
    event: 'screen', sessionId: s1.id, subscriptionId: 'sub-1', kind: 'change', info: s1,
    snapshot: { ...makeSnapshot(s1, 5, 'DELTA'), incremental: true, baseRevision: 99, changes: [] },
  });
  for (let i = 0; i < 20 && subscribeCalls < 2; i++) await delay(10);
  assert.equal(subscribeCalls, 2, 'delta miss must immediately re-subscribe');
  assert.ok(written().includes('FRAME_2'));

  // Guard: mismatched current() row during screen event must not crash.
  client.emit('event', {
    event: 'screen', sessionId: '00000000-0000-0000-0000-000000000000', subscriptionId: 'sub-2',
    kind: 'control', info: s1,
  });

  // O Open burst dedup: two rapid O presses on same session reuse the same requestId; after window, fresh requestId.
  const listCount = () => calls.filter(c => c.method === 'list').length;
  const before1 = listCount();
  input.emit('data', 'o');
  for (let i = 0; i < 20 && listCount() <= before1; i++) await delay(10);
  await tick();
  clock += 500;
  const before2 = listCount();
  input.emit('data', 'o');
  for (let i = 0; i < 20 && listCount() <= before2; i++) await delay(10);
  await tick();
  clock += 4000;
  const before3 = listCount();
  input.emit('data', 'o');
  for (let i = 0; i < 20 && listCount() <= before3; i++) await delay(10);
  await tick();
  const openIds = calls.filter(c => c.method === 'open').map(c => c.params.requestId);
  assert.equal(openIds.length, 3);
  assert.equal(openIds[0], openIds[1], 'burst double-tap O must reuse requestId');
  assert.notEqual(openIds[1], openIds[2], 'O after dedup window should generate a new requestId');

  // F on running session rejects with message without calling forget.
  input.emit('data', 'f');
  await tick();
  assert.equal(calls.filter(c => c.method === 'forget').length, 0);
  assert.ok(written().includes('Only exited or lost sessions can be forgotten'));

  // Move to exited beta and press F: calls forget and shows status.
  input.emit('data', '\x1b[B');
  await tick();
  const beforeForget = listCount();
  input.emit('data', 'f');
  for (let i = 0; i < 20 && listCount() <= beforeForget; i++) await delay(10);
  await tick();
  assert.equal(calls.filter(c => c.method === 'forget')[0].params.session, s2.id);
  assert.ok(written().includes('Session forgotten'));

  input.emit('data', 'q');
  assert.equal(await done, undefined);
  console.log('PASS delta miss immediate resync, row guard, O requestId dedup, and F forget');
}

// 3. Subscribe error backoff & preserving transient user status message across polls.
{
  const s1 = makeSession({ name: 'flaky', status: 'running' });
  let clock = 10000;
  let subscribeCalls = 0;
  let listCalls = 0;
  let shouldFail = true;
  const client = Object.assign(new EventEmitter(), {
    hello: {
      brokerInstanceId: randomUUID(),
      capabilities: ['list', 'subscribe', 'unsubscribe', 'close', 'forget'],
      access: { principalId: randomUUID(), displayName: 'Local operator', role: 'control', permissions: rolePermissions.control },
    },
    async request(method) {
      if (method === 'list') {
        listCalls++;
        return [{ ...s1, control: { ...s1.control } }];
      }
      if (method === 'subscribe') {
        subscribeCalls++;
        if (shouldFail) throw new BridgeError('SUB_FAIL', 'nope');
        return { subscriptionId: 'sub-ok', snapshot: makeSnapshot(s1, 2, 'RECOVERED') };
      }
      if (method === 'unsubscribe') return { unsubscribed: true };
      throw new BridgeError('UNEXPECTED', method);
    },
  });

  const { input, output, written } = makeTty(90, 24);
  const done = browse(client, { query: '' }, {
    input, output, now: () => clock, baseBackoffMs: 2000, maxBackoffMs: 10000, pollMs: 25, platform: 'win32',
  });

  // Wait for multiple polls within the 2000ms backoff window: subscribe must only be attempted ONCE.
  for (let i = 0; i < 40 && listCalls < 4; i++) await delay(15);
  assert.equal(subscribeCalls, 1, 'subscribe must back off instead of retrying every poll');

  // Trigger a transient user status message; advance past backoff so retry fails again -> message must NOT be overwritten.
  input.emit('data', 'f');
  await tick();
  clock += 2500;
  const beforeLists = listCalls;
  for (let i = 0; i < 40 && listCalls < beforeLists + 2; i++) await delay(15);
  assert.equal(subscribeCalls, 2, 'subscribe should retry once backoff expires');
  assert.ok(!written().split('Only exited or lost sessions can be forgotten').at(-1).includes('Preview unavailable: SUB_FAIL'),
    'subscribe failure must not overwrite active transient user message');

  // State/generation change bypasses backoff immediately and recovers preview.
  shouldFail = false;
  s1.control.generation += 1;
  for (let i = 0; i < 40 && subscribeCalls < 3; i++) await delay(15);
  assert.equal(subscribeCalls, 3, 'revision/generation change should bypass backoff');
  assert.ok(written().includes('RECOVERED'));

  input.emit('data', 'q');
  assert.equal(await done, undefined);
  console.log('PASS subscribe error backoff per (id, revision) and transient message preservation');
}

// 4. runTui reuses existing BridgeClient on Enter and only opens narrowed observer client on V.
{
  const brokerInstanceId = randomUUID();
  const principalId = randomUUID();
  const sessionId = randomUUID();
  const connectCalls = [];
  const detachCalls = [];
  const attachClients = [];
  let closedCount = 0;
  function makeMockClient(role) {
    const c = Object.assign(new EventEmitter(), {
      role,
      hello: {
        brokerInstanceId,
        capabilities: ['list', 'subscribe', 'unsubscribe', 'attach', 'detach'],
        access: {
          principalId, displayName: 'Local operator', role,
          permissions: role === 'observer' ? rolePermissions.observer : rolePermissions.control,
        },
      },
      async request(method, params) {
        if (method === 'attach') return { viewId: 'view-' + role + '-' + attachClients.length };
        if (method === 'detach') { detachCalls.push(params.viewId); return { detached: true }; }
        return {};
      },
      close() { closedCount++; },
    });
    return c;
  }
  const choices = [
    { session: sessionId, readOnly: false }, // Enter #1 -> reuse
    { session: sessionId, readOnly: false }, // Enter #2 -> still reuse
    { session: sessionId, readOnly: true },  // V watch -> narrowed observer
    undefined,                               // Q quit
  ];
  let step = 0;
  await runTui({
    async connect(opts = {}) {
      connectCalls.push(opts.role ?? 'default');
      return makeMockClient(opts.role ?? 'control');
    },
    async browseFn() { return choices[step++]; },
    async attachFn(viewer, session) {
      assert.equal(session, sessionId);
      attachClients.push(viewer.hello.access.role);
      await viewer.request('attach', { session });
    },
  });
  assert.deepEqual(connectCalls, ['default', 'observer'], 'Enter must reuse existing client; only V opens observer');
  assert.deepEqual(attachClients, ['control', 'control', 'observer']);
  assert.equal(detachCalls.length, 2, 'reused interactive client must detach view cleanly on return');
  assert.equal(closedCount, 2, 'observer closed after watch and main client closed on quit');
  console.log('PASS runTui reuses BridgeClient on Enter and narrows only for V watch');
}

// 5. End-to-end PTY test through the public entry point.
await isolated(async ({ env, peer, hello }) => {
  const admin = await peer();
  await admin.call('hello', { ...hello, role: 'control' });
  const create = name => admin.call('create', { name, program: process.execPath, cwd, args: ['-e',
    "process.stdin.setRawMode(true); process.stdin.on('data', d => console.log('INPUT_' + d));" +
    "console.log('READY_' + process.argv[1]);", name] });
  const a = await create('alpha');
  const b = await create('beta');
  const session = a.id;
  const { lease } = await admin.call('acquire', { session, agent: 'Writer', ttlMs: 60000 });
  const tty = new xterm.Terminal({ cols: 110, rows: 24, allowProposedApi: true });
  let exit;
  const app = startPty({ program: process.execPath, args: ['src/tui.js'], cols: tty.cols, rows: tty.rows, cwd, env },
    data => tty.write(data), result => { exit = result; });
  await app.started;
  function screen() {
    const buffer = tty.buffer.active;
    return Array.from({ length: tty.rows }, (_, n) => buffer.getLine(buffer.baseY + n)?.translateToString(true)).join('\n');
  }
  async function until(predicate, label) {
    for (let i = 0; i < 400; i++) {
      if (predicate(screen())) return;
      if (exit) break;
      await delay(50);
    }
    assert.fail(label + '\n' + screen());
  }
  const see = text => until(s => s.includes(text), text);
  const list = () => admin.call('list');
  try {
    await see('READY_alpha');
    assert.match(screen(), /alpha +Local operator +\d\d-\d\d \d\d:\d\d +Writer/);
    await admin.call('snapshot', { session });
    await admin.call('input', { session, lease, text: 'A' });
    await see('INPUT_A');
    await app.write('\x1b[B');
    await see('READY_beta');
    assert.ok(!screen().includes('INPUT_A'));
    await app.write('d');
    await see(b.id);
    await app.write('d');
    await see('READY_beta');
    await app.write('\x1b[A');
    await see('INPUT_A');
    const [first, second] = await list();
    assert.equal(first.viewerCount + second.viewerCount, 0);
    assert.equal(first.control.owner, 'agent');
    assert.deepEqual(first.size, a.size);
    console.log('PASS creator, active writer, live preview, switching without viewers, resize or takeover');

    await app.write('v');
    await see('READ ONLY');
    await app.write('x');
    await see('Nothing sent');
    await app.write('\x1dd');
    await see('Preview');
    assert.equal((await list())[0].control.owner, 'agent');
    await app.write('\r');
    await see('AGENT Writer');
    await app.write('B');
    await see('INPUT_B');
    assert.equal((await list())[0].control.owner, 'human');
    await app.write('\x1dg');
    await see('AVAILABLE');
    await app.write('\x1dd');
    await see('Preview');
    await see('INPUT_B');
    // Re-attach a second time via Enter to prove reused client detached cleanly.
    await app.write('\r');
    await see('AVAILABLE');
    await app.write('\x1dd');
    await see('Preview');
    assert.equal((await list())[0].viewerCount, 0);
    console.log('PASS watch, repeated attach with reused client, human takeover, handoff and return');

    const { viewId } = await admin.call('attach', { session, viewerPid: process.pid, cols: 100, rows: 30 });
    await admin.call('view-ready', { viewId });
    await admin.call('human-private', { viewId, active: true });
    await see('Private session');
    assert.ok(!screen().includes('INPUT_B'));
    await app.write('/beta\r');
    await see('READY_beta');
    assert.ok(!screen().includes('alpha'));
    await app.write('k');
    await see('Type yes');
    assert.match(screen().split('\n').at(-1), /Q Quit/);
    await app.write('no\r');
    await see('Cancelled');
    assert.equal((await list())[1].status, 'running');
    await app.write('k');
    await see('Type yes');
    await app.write('yes\r');
    await see('exited');
    assert.equal((await list())[1].status, 'exited');
    // Use F keybind to forget exited beta cleanly.
    await app.write('f');
    await see('Session forgotten');
    await until(s => s.includes('No matches'), 'forgotten beta removed from filtered list');
    assert.equal((await list()).some(s => s.id === b.id), false);
    await app.write('\x1b');
    await see('1 session');
    await app.write('n');
    await see('New shell name');
    await app.write('gamma\r');
    await see('> gamma');
    const extra = await create('extra');
    await see('3 sessions');
    await app.write('\x1b[B');
    await see('READY_extra');
    await app.write('k');
    await see('Type yes');
    await admin.call('close', { session: extra.id });
    await see('Session gone');
    await until(s => /> extra +[^\n]*exited/.test(s), 'extra exited');
    await admin.call('forget', { session: extra.id });
    await see('> alpha');
    await app.write('yes\r');
    await until(s => s.includes('Preview') && !s.includes('Session gone'), 'prompt dismissed');
    await app.write('d');
    await see(a.id);
    assert.equal((await list())[0].viewerCount, 1, 'only the original private view remains');
    await admin.call('detach', { viewId });
    await see('Human offline');
    console.log('PASS stale confirmation consumes Enter without attaching a different PTY, disconnected owner visible');
    await app.write('q');
    await until(() => exit, 'quit');
    assert.equal(exit.exitCode, 0);
    const remaining = (await list()).filter(s => s.status === 'running');
    assert.deepEqual(remaining.map(s => s.name), ['alpha', 'gamma']);
    assert.equal(remaining[0].pid, a.pid);
    console.log('PASS privacy clears preview, filter, close confirmation, forget, new shell and quit without killing sessions');
  } finally {
    if (!exit) await app.close();
    tty.dispose();
  }
});
