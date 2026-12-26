// Run unit checks on vtbtui state/layout and the public entry point in a second PTY.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import xterm from '@xterm/headless';
import { BridgeError } from '../src/errors.js';
import { rolePermissions } from '../src/protocol.js';
import { startPty } from '../src/pty.js';
import { applyFrame, browse, layout, runTui } from '../src/tui.js';
import { cwd, exec, isolated } from './wire.js';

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
    grid: [{ wrapped: false, runs: [{ width: 1, cells: [...text] }] },
      ...Array.from({ length: session.size.rows - 1 }, () => ({ wrapped: false, runs: [{ width: 1, cells: [''] }] }))],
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
  const context = { target: 'Declared target label', remoteTask: 'Declared task label' };
  const offline = { ...s1, creationContext: context, control: { ...s1.control, owner: 'human', disconnected: true } };
  const peers = Array.from({ length: 12 }, () => s2);
  for (const height of [13, 14, 15, 16, 17]) {
    const rows = layout({ items: [offline, ...peers], index: 0, details: true, footer, message: '', query: '',
      width: 64, height, guided: 'Off' }).map(line => stripAnsi(line ?? '')).join('\n');
    assert.ok(rows.includes('Human offline') && rows.includes('Guided prompts  Off') && rows.includes('Size'));
    assert.ok(rows.includes('Target declared at creation') && rows.includes('Task declared at creation'));
  }
  const initial = makeSnapshot(s1, 10, 'CURRENT');
  assert.equal(applyFrame(initial, makeSnapshot(s1, 9, 'STALE')), initial);
  assert.equal(applyFrame(initial, { ...initial, incremental: true, revision: 11, baseRevision: 10, scrollUp: 1, changes: [] }), null);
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
        return { subscriptionId: 'sub-' + subscribeCalls, snapshot: makeSnapshot(sessions.find(s => s.id === params.session),
          subscribeCalls === 1 ? 1 : 5, 'FRAME_' + subscribeCalls) };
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

  // Keep the existing feed through privacy, accepting the broker's fresh
  // restoration snapshot without an unnecessary extra subscription.
  client.emit('event', { event: 'screen', sessionId: s1.id, subscriptionId: 'sub-2', kind: 'privacy', info: { ...s1, private: true } });
  assert.ok(written().includes('Private session'));
  client.emit('event', { event: 'screen', sessionId: s1.id, subscriptionId: 'sub-2', kind: 'privacy', info: s1,
    snapshot: makeSnapshot(s1, 6, 'PRIVACY_RECOVERED') });
  await tick();
  assert.equal(subscribeCalls, 2);
  assert.ok(written().includes('PRIVACY_RECOVERED'));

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

  // Move to exited beta and press F: cancellation then an exact-ID confirmation.
  input.emit('data', '\x1b[B');
  await tick();
  const beforeForget = listCount();
  input.emit('data', 'f');
  await tick();
  assert.ok(written().includes('Forget ' + s2.id.slice(0, 8)));
  assert.equal(calls.filter(c => c.method === 'forget').length, 0);
  input.emit('data', 'no\r');
  await tick();
  assert.equal(calls.filter(c => c.method === 'forget').length, 0);
  input.emit('data', 'f');
  input.emit('data', 'yes\r');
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

// A reply can be lost after the broker binds a view or installs a feed.
// Reuse is safe only after the previous connection-scope is known empty.
{
  const session = makeSession();
  const brokerInstanceId = randomUUID();
  const principalId = randomUUID();
  for (const failure of ['inflight-attach', 'timed-out-attach', 'failed-unsubscribe']) {
    const connections = [];
    let attachments = 0;
    const connect = async () => {
      const connection = Object.assign(new EventEmitter(), {
        hello: { brokerInstanceId, access: { principalId, role: 'control', permissions: rolePermissions.control },
          capabilities: ['list', 'subscribe', 'unsubscribe', 'attach', 'detach'] },
        active: false, subscribed: false, closed: false,
        async request(method) {
          if (method === 'list') return [session];
          if (method === 'subscribe') {
            assert.equal(this.subscribed, false);
            this.subscribed = true;
            return { subscriptionId: randomUUID(), snapshot: makeSnapshot(session, 1, 'INITIAL') };
          }
          if (method === 'unsubscribe') {
            if (failure === 'failed-unsubscribe' && connections.length === 1) throw new BridgeError('REQUEST_TIMEOUT', 'cleanup uncertain');
            this.subscribed = false;
            return { unsubscribed: true };
          }
          if (method === 'attach') {
            assert.equal(this.active || this.subscribed, false, 'unconfirmed resources survived reuse');
            this.active = true;
            attachments++;
            if (attachments === 1 && failure === 'inflight-attach') return new Promise(() => {});
            if (attachments === 1 && failure === 'timed-out-attach') throw new BridgeError('REQUEST_TIMEOUT', 'reply lost');
            return { viewId: randomUUID() };
          }
          if (method === 'detach') {
            this.active = false;
            return { detached: true };
          }
          throw new Error(method);
        },
        close() { this.closed = true; this.active = this.subscribed = false; },
      });
      connections.push(connection);
      return connection;
    };
    let browseCalls = 0;
    await runTui({
      connect,
      async browseFn(client, state) {
        browseCalls++;
        if (failure === 'failed-unsubscribe' && browseCalls === 1) {
          const tty = makeTty();
          const selection = browse(client, state, { ...tty, pollMs: 60000 });
          for (let i = 0; i < 100 && !tty.written().includes('INITIAL'); i++) await delay(5);
          assert.ok(tty.written().includes('INITIAL'));
          await tick();
          tty.input.emit('data', '\r');
          return selection;
        }
        if (failure === 'failed-unsubscribe' ? browseCalls === 2 : browseCalls === 3) return undefined;
        return { session: session.id, readOnly: false };
      },
      async attachFn(viewer) {
        const request = viewer.request('attach', { session: session.id });
        if (!attachments || attachments !== 1 || failure !== 'inflight-attach') await request;
        // Simulate attachTerminal returning on Ctrl+C before attachment reply.
      },
    });
    assert.equal(connections.length, 2, failure);
    assert.ok(connections.every(c => c.closed && !c.active && !c.subscribed));
    assert.equal(attachments, failure === 'failed-unsubscribe' ? 1 : 2);
  }
  console.log('PASS uncertain in-flight/timed-out attach and failed unsubscribe discard connections');
}

// Reconnection is also required inside the browser, before any attachment.
// A subsequent selection uses its own subscription on the new connection.
{
  const a = makeSession({ name: 'a' }), b = makeSession({ name: 'b' });
  const brokerInstanceId = randomUUID(), principalId = randomUUID();
  for (const failure of ['subscribe', 'unsubscribe']) {
    const connections = [];
    let browseCalls = 0;
    await runTui({
      async connect() {
        const first = connections.length === 0;
        const client = Object.assign(new EventEmitter(), {
          hello: { brokerInstanceId, access: { principalId, role: 'observer', permissions: rolePermissions.observer },
            capabilities: ['list', 'subscribe', 'unsubscribe'] },
          async request(method, params) {
            if (method === 'list') return [a, b];
            if (method === 'subscribe') {
              assert.equal(this.active, undefined, 'old feed survived connection recovery');
              this.active = params.session;
              if (first && failure === 'subscribe') throw new BridgeError('REQUEST_TIMEOUT', 'lost subscribe reply');
              const session = [a, b].find(row => row.id === params.session);
              return { subscriptionId: randomUUID(), snapshot: makeSnapshot(session, 1, 'READY_' + session.name) };
            }
            if (method === 'unsubscribe') {
              if (first && failure === 'unsubscribe') throw new BridgeError('REQUEST_TIMEOUT', 'lost unsubscribe reply');
              this.active = undefined;
              return { unsubscribed: true };
            }
            throw new Error(method);
          },
          close() { this.active = undefined; this.closed = true; },
        });
        connections.push(client);
        return client;
      },
      async browseFn(client, state) {
        const first = ++browseCalls === 1;
        const tty = makeTty();
        const done = browse(client, state, { ...tty, baseBackoffMs: 5, maxBackoffMs: 5, pollMs: 10 });
        if (first && failure === 'subscribe') return done;
        const expected = first || failure === 'subscribe' ? 'READY_a' : 'READY_b';
        for (let i = 0; i < 100 && !tty.written().includes(expected); i++) await delay(5);
        assert.ok(tty.written().includes(expected));
        tty.input.emit('data', first ? '\x1b[B' : 'q');
        return done;
      },
      async attachFn() { assert.fail('Preview reconnection must not attach'); },
    });
    assert.equal(connections.length, 2, failure);
    assert.ok(connections.every(client => client.closed && client.active === undefined));
  }
  console.log('PASS preview switch and uncertain subscribe reconnect without attachment or stranded feeds');
}

// Protect the subscription reply boundary when output and selection change
// together, especially a privacy update arriving before its subscribe reply.
{
  const a = makeSession({ name: 'first' }), b = makeSession({ name: 'second' });
  const id = randomUUID();
  let finishSubscribe, unsubscribed = false, calls = 0;
  const client = Object.assign(new EventEmitter(), {
    hello: { brokerInstanceId: randomUUID(), access: { role: 'observer', permissions: rolePermissions.observer },
      capabilities: ['list', 'subscribe', 'unsubscribe'] },
    async request(method) {
      if (method === 'list') return [{ ...a }, { ...b }];
      if (method === 'subscribe') {
        calls++;
        return new Promise(resolve => { finishSubscribe = resolve; });
      }
      if (method === 'unsubscribe') { unsubscribed = true; return { unsubscribed: true }; }
    },
  });
  const tty = makeTty();
  const done = browse(client, { query: '' }, { ...tty, pollMs: 60000 });
  for (let i = 0; i < 50 && !finishSubscribe; i++) await delay(5);
  assert.ok(finishSubscribe);
  tty.input.emit('data', '\x1b[B');
  assert.ok(tty.written().includes('Preview   |   Read only   |   second'));
  client.emit('event', { event: 'screen', sessionId: a.id, subscriptionId: randomUUID(), kind: 'change', info: a,
    snapshot: makeSnapshot(a, 2, 'UNRELATED_FEED') });
  // Entering private mode can publish a takeover before the privacy change.
  // Neither that intermediate state nor the initial frame may flash on A.
  const takeover = { ...a, control: { ...a.control, generation: 2, owner: 'human' } };
  client.emit('event', { event: 'screen', sessionId: a.id, subscriptionId: id, kind: 'control', info: takeover });
  const privateInfo = { ...takeover, private: true, control: { ...takeover.control, generation: 3, private: true } };
  client.emit('event', { event: 'screen', sessionId: a.id, subscriptionId: id, kind: 'privacy', info: privateInfo });
  tty.input.emit('data', '\x1b[A');
  finishSubscribe({ subscriptionId: id, snapshot: makeSnapshot(a, 1, 'STALE_BEFORE_PRIVACY') });
  await tick();
  assert.ok(tty.written().includes('Private session'));
  assert.ok(!tty.written().includes('UNRELATED_FEED') && !tty.written().includes('STALE_BEFORE_PRIVACY'));
  const restored = { ...a, control: { ...a.control, generation: 4 } };
  client.emit('event', { event: 'screen', sessionId: a.id, subscriptionId: id, kind: 'privacy', info: restored,
    snapshot: makeSnapshot(restored, 3, 'FRESH_AFTER_PRIVACY') });
  await tick();
  assert.ok(tty.written().includes('FRESH_AFTER_PRIVACY'));
  assert.equal(calls, 1);
  tty.input.emit('data', 'q');
  await done;
  assert.equal(unsubscribed, true);
  console.log('PASS in-flight selection and privacy events suppress old frame and retain the recovered feed');
}

// Forget confirmation survives live inventory changes exactly like Kill.
{
  const a = makeSession({ name: 'a', status: 'exited' });
  const b = makeSession({ name: 'b', status: 'lost' });
  let sessions = [a, b];
  const forgotten = [];
  const client = Object.assign(new EventEmitter(), {
    hello: { brokerInstanceId: randomUUID(), access: { role: 'control', permissions: rolePermissions.control }, capabilities: ['list', 'forget'] },
    async request(method, params) {
      if (method === 'list') return sessions;
      if (method === 'forget') forgotten.push(params.session);
    },
  });
  const tty = makeTty();
  const done = browse(client, { query: '' }, { ...tty, pollMs: 10 });
  for (let i = 0; i < 50 && !tty.written().includes('2 sessions'); i++) await delay(5);
  tty.input.emit('data', 'f');
  assert.ok(tty.written().includes('Forget ' + a.id.slice(0, 8)));
  sessions = [b];
  for (let i = 0; i < 50 && !tty.written().includes('Session gone'); i++) await delay(5);
  assert.ok(tty.written().includes('Session gone'));
  tty.input.emit('data', 'yes\r');
  assert.deepEqual(forgotten, []);
  tty.input.emit('data', 'q');
  assert.equal(await done, undefined);
  console.log('PASS Forget confirmation never follows selection after its UUID disappears');
}

// An SSH view or delegated read-only view must never consult or mutate the
// operator's local guided prompt state, even when Details is open.
{
  for (const [role, sshHost] of [['observer', undefined], ['control', 'relay-fixture']]) {
    const session = makeSession();
    const client = Object.assign(new EventEmitter(), {
      sshHost,
      hello: { brokerInstanceId: randomUUID(), access: { role, permissions: rolePermissions[role] }, capabilities: ['list'] },
      async request() { return [session]; },
    });
    const tty = makeTty();
    let changes = 0;
    const done = browse(client, { query: '' }, { ...tty, pollMs: 10,
      async readGuided() { changes++; return true; }, async writeGuided() { changes++; } });
    for (let i = 0; i < 50 && !tty.written().includes('alpha-session'); i++) await delay(5);
    tty.input.emit('data', 'd');
    await tick();
    assert.ok(tty.written().includes('Guided prompts  Off (unavailable)'));
    tty.input.emit('data', 'g');
    await tick();
    assert.equal(changes, 0);
    tty.input.emit('data', 'q');
    await done;
  }
  console.log('PASS SSH and read-only Details cannot read or change guided state');
}

// 5. End-to-end PTY test through the public entry point.
await isolated(async ({ env, peer, hello, file, info }) => {
  const admin = await peer();
  await admin.call('hello', { ...hello, role: 'control' });
  const create = (name, creationContext) => admin.call('create', { name, creationContext, program: process.execPath, cwd, args: ['-e',
    "process.stdin.setRawMode(true); process.stdin.on('data', d => console.log('INPUT_' + d));" +
    "console.log('READY_' + process.argv[1]);", name] });
  const a = await create('alpha', { target: 'lab-host-A', remoteTask: 'synthetic validation' });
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
  const record = id => file(`guided-${info.brokerInstanceId}-${id}.json`);
  async function guiding(id, environment = env) {
    const script = `import { guidedEnabled } from './src/guided.js'; console.log(await guidedEnabled(process.argv[1], process.argv[2]));`;
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script, info.brokerInstanceId, id],
      { cwd, env: environment, windowsHide: true, timeout: 5000 });
    return stdout.trim() === 'true';
  }
  try {
    await see('READY_alpha');
    assert.match(screen(), /alpha +Local operator +\d\d-\d\d \d\d:\d\d +Writer/);
    await app.write('d');
    await see('Target declared at creation  lab-host-A');
    await see('Task declared at creation  synthetic validation');
    await see('Guided prompts  Off');
    await app.write('g');
    await see('Guided prompts  On');
    assert.deepEqual(JSON.parse(await fs.readFile(record(a.id), 'utf8')),
      { brokerInstanceId: info.brokerInstanceId, session: a.id, enabled: true });
    assert.equal(await guiding(a.id), true);
    assert.equal(await guiding(b.id), false);
    assert.equal(await guiding(a.id.toUpperCase()), false);
    assert.equal(await guiding(a.id, { ...env, VTB_SSH_HOST: 'unreachable-test-only' }), false);
    const setter = `import { setGuided } from './src/guided.js'; try { await setGuided(process.argv[1], process.argv[2], false); } catch (e) { console.log(e.code); }`;
    const denied = await exec(process.execPath, ['--input-type=module', '-e', setter, info.brokerInstanceId, a.id],
      { cwd, env: { ...env, VTB_CREDENTIAL_FILE: file('synthetic-delegated.json') }, windowsHide: true, timeout: 5000 });
    assert.equal(denied.stdout.trim(), 'FORBIDDEN');
    assert.equal(await guiding(a.id), true);
    await fs.writeFile(record(a.id), 'invalid-json');
    assert.equal(await guiding(a.id), false);
    await see('Guided prompts  Off');
    await app.write('g');
    await see('Guided prompts  On');
    assert.equal(await guiding(a.id), true);
    await app.write('g');
    await see('Guided prompts  Off');
    assert.equal(await guiding(a.id), false);
    await app.write('d');
    await see('READY_alpha');
    console.log('PASS declared-at-creation Details and local per-session guided opt-in/out, exact UUID and SSH disabled');
    await admin.call('snapshot', { session });
    await admin.call('input', { session, lease, text: 'A' });
    await see('INPUT_A');
    await app.write('\x1b[B');
    await see('READY_beta');
    assert.ok(!screen().includes('INPUT_A'));
    await app.write('d');
    await see(b.id);
    await see('Guided prompts  Off');
    await app.write('g');
    await see('Guided prompts  On');
    assert.equal(await guiding(b.id), true);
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
    await app.write('d');
    await see('Guided prompts  Off (unavailable)');
    assert.ok(!screen().includes('lab-host-A'));
    await app.write('d');
    await see('Private session');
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
    assert.equal(await guiding(b.id), false);
    await assert.rejects(fs.access(record(b.id)), { code: 'ENOENT' });
    // Simulate a late local publication after exit. Forget reaps the exact
    // record even when the normal end transition already ran.
    await fs.writeFile(record(b.id), JSON.stringify({ brokerInstanceId: info.brokerInstanceId, session: b.id, enabled: true }),
      { mode: 0o600, flag: 'wx' });
    // Use F keybind to forget exited beta cleanly.
    await app.write('f');
    await see('Forget ' + b.id.slice(0, 8));
    await app.write('yes\r');
    await see('Session forgotten');
    await until(s => s.includes('No matches'), 'forgotten beta removed from filtered list');
    assert.equal((await list()).some(s => s.id === b.id), false);
    await assert.rejects(fs.access(record(b.id)), { code: 'ENOENT' });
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
    // A leftover record for a vanished session is tied to this exact
    // runtime owner. The fixture checks that stopping reaps this record.
    const orphan = randomUUID();
    await fs.writeFile(record(orphan), JSON.stringify({ brokerInstanceId: info.brokerInstanceId, session: orphan, enabled: true }),
      { mode: 0o600, flag: 'wx' });
    console.log('PASS privacy clears preview, filter, close confirmation, forget, new shell and quit without killing sessions');
  } finally {
    if (!exit) await app.close();
    tty.dispose();
  }
});
