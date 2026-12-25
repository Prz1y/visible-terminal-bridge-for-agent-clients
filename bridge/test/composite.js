import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BridgeError } from '../src/errors.js';
import { hasCapability, inspectScreenSafety, terminalOpen, terminalRun } from '../src/composite.js';
import { cliPath, cwd, isolated, waitForExit } from './wire.js';

const NOW = '2026-12-25T03:00:00.000Z';

function makeControl(overrides = {}) {
  return {
    owner: 'available',
    agent: null,
    principalId: null,
    generation: 1,
    expiresAt: null,
    viewId: null,
    disconnected: false,
    private: false,
    ...overrides,
  };
}

function makeSession(id = randomUUID(), overrides = {}) {
  return {
    id,
    name: 'demo',
    pid: 4242,
    program: 'sh',
    status: 'running',
    createdAt: NOW,
    exitedAt: null,
    lostAt: null,
    sshConnection: 'unknown',
    remoteTask: 'unknown',
    private: false,
    exit: null,
    size: { cols: 80, rows: 24 },
    control: makeControl(),
    ...overrides,
  };
}

function makeSnapshot(session, overrides = {}) {
  return {
    ...session,
    revision: 5,
    buffer: 'normal',
    cursor: { col: 10, row: 1, visible: true },
    modes: {
      applicationCursorKeys: false,
      applicationKeypad: false,
      bracketedPaste: false,
      sendFocus: false,
      mouseTracking: 'none',
      sgrMouse: false,
    },
    incremental: false,
    lines: ['ready', 'user@host:~$ ', ''],
    ...overrides,
  };
}

function makeInfo(features = []) {
  return {
    brokerRunning: true,
    protocol: 3,
    capabilities: {
      methods: ['info', 'list', 'create', 'open', 'acquire', 'snapshot', 'input', 'release', 'close'],
      features: ['create.once', 'input.handoff', 'wait.fresh', ...features],
      observe: ['change', 'text', 'quiet', 'exit', 'delta'],
    },
  };
}

function createMockRpc(handlers) {
  const calls = [];
  const callRpc = async (method, params, options) => {
    calls.push({ method, params, options });
    const handler = handlers[method];
    if (!handler) throw new Error(`Unexpected RPC call: ${method}`);
    return typeof handler === 'function' ? handler(params, options, calls) : handler;
  };
  return { calls, callRpc };
}

test('hasCapability and inspectScreenSafety helpers', () => {
  const baseline = makeInfo();
  assert.equal(hasCapability(baseline, 'create.autoAttach'), false);
  assert.equal(hasCapability(baseline, 'input.afterEcho'), false);

  const enhanced = makeInfo(['create.autoAttach', 'input.afterEcho', 'input.settleQuietMs']);
  assert.equal(hasCapability(enhanced, 'create.autoAttach'), true);
  assert.equal(hasCapability(enhanced, 'input.afterEcho'), true);
  assert.equal(hasCapability(enhanced, 'input.settleQuietMs'), true);

  const sess = makeSession();
  assert.equal(inspectScreenSafety(makeSnapshot(sess)), null);
  assert.equal(inspectScreenSafety(makeSnapshot(sess, { status: 'exited' })).code, 'SESSION_EXITED');
  assert.equal(inspectScreenSafety(makeSnapshot(sess, { buffer: 'alternate' })).code, 'ALTERNATE_BUFFER');
  assert.equal(inspectScreenSafety(makeSnapshot(sess, { modes: { ...makeSnapshot(sess).modes, alternate: true } })).code, 'ALTERNATE_BUFFER');

  for (const line of [
    "root@10.8.149.176's password: ",
    '[sudo] password for alice: ',
    "Enter passphrase for key '/root/.ssh/id_ed25519': ",
    'PIN: ',
  ]) {
    const snap = makeSnapshot(sess, { lines: ['connecting...', line, ''], cursor: { col: line.length, row: 1, visible: true } });
    assert.equal(inspectScreenSafety(snap)?.code, 'PASSWORD_PROMPT', line);
  }
  const safePath = makeSnapshot(sess, { lines: ['user@host:/etc/password$ '], cursor: { col: 25, row: 0, visible: true } });
  assert.equal(inspectScreenSafety(safePath), null);
});

test('terminal_open full flow on baseline dev broker (raw and compact)', async () => {
  const sessionId = randomUUID();
  const operationId = randomUUID();
  const lease = randomUUID();
  const viewId = randomUUID();
  const sess = makeSession(sessionId);
  const acquiredControl = makeControl({ owner: 'agent', agent: 'tester', generation: 2 });
  const snap = makeSnapshot(makeSession(sessionId, { control: acquiredControl }), { revision: 3 });

  const { calls, callRpc } = createMockRpc({
    info: () => makeInfo(),
    create: params => {
      assert.equal(params.attach, undefined);
      assert.equal(params.holdOnExit, undefined);
      assert.equal(params.remoteTask, undefined);
      assert.equal(params.target, undefined);
      return sess;
    },
    open: (params, options) => {
      assert.equal(params.session, sessionId);
      assert.equal(params.requestId, `create:${operationId}`);
      assert.equal(options.timeoutMs, 16000);
      return { viewId, sessionId, ownerId: randomUUID(), kind: 'window', state: 'attached', primary: true, readOnly: false, viewerPid: 9001 };
    },
    acquire: params => {
      assert.equal(params.includeSnapshot, undefined);
      return { session: sessionId, lease, control: acquiredControl };
    },
    snapshot: params => {
      assert.equal(params.session, sessionId);
      assert.equal(params.history, 20);
      return snap;
    },
  });

  const raw = await terminalOpen({
    name: 'demo',
    operationId,
    remoteTask: 'check disk',
    target: 'root@10.0.0.1',
    holdOnExit: 'always',
    acquire: true,
    history: 20,
  }, { callRpc, agent: 'tester', compact: false });

  assert.deepEqual(calls.map(c => c.method), ['info', 'create', 'open', 'acquire', 'snapshot']);
  assert.equal(raw.session.id, sessionId);
  assert.equal(raw.session.exit, null);
  assert.equal(raw.view.state, 'attached');
  assert.equal(raw.attachError, undefined);
  assert.equal(raw.lease, lease);
  assert.equal(raw.generation, 2);
  assert.equal(raw.snapshot.revision, 3);
  assert.equal(raw.snapshot.modes.mouseTracking, 'none');

  const compact = await terminalOpen({
    name: 'demo',
    operationId,
    acquire: true,
    history: 20,
  }, { callRpc, agent: 'tester', compact: true });
  assert.equal(Object.hasOwn(compact.session, 'exit'), false);
  assert.deepEqual(compact.snapshot.modes, {});
});

test('terminal_open uses single-RPC fast paths on capability-enhanced broker', async () => {
  const sessionId = randomUUID();
  const operationId = randomUUID();
  const lease = randomUUID();
  const viewId = randomUUID();
  const tabOf = randomUUID();
  const sess = makeSession(sessionId);
  const acquiredControl = makeControl({ owner: 'agent', agent: 'tester', generation: 4 });
  const snap = makeSnapshot(makeSession(sessionId, { control: acquiredControl }), { revision: 7 });
  const view = { viewId, sessionId, ownerId: randomUUID(), kind: 'tab', state: 'attached', primary: false, readOnly: true, viewerPid: 9002 };

  const { calls, callRpc } = createMockRpc({
    info: () => makeInfo(['create.autoAttach', 'create.holdOnExit', 'list.context', 'acquire.includeSnapshot']),
    create: params => {
      assert.equal(params.attach, true);
      assert.deepEqual(params.attachOptions, { tabOf, readOnly: true, requestId: `create:${operationId}` });
      assert.equal(params.holdOnExit, 'onError');
      assert.equal(params.remoteTask, 'inspect raid');
      assert.equal(params.target, 'root@10.8.149.17');
      return { ...sess, view };
    },
    acquire: params => {
      assert.equal(params.includeSnapshot, true);
      assert.equal(params.history, 50);
      return { session: sessionId, lease, control: acquiredControl, snapshot: snap };
    },
  });

  const result = await terminalOpen({
    operationId,
    attachOptions: { tabOf, readOnly: true },
    holdOnExit: 'onError',
    remoteTask: 'inspect raid',
    target: 'root@10.8.149.17',
    acquire: true,
    history: 50,
  }, { callRpc, agent: 'tester', compact: false });

  assert.deepEqual(calls.map(c => c.method), ['info', 'create', 'acquire']);
  assert.equal(result.session.id, sessionId);
  assert.equal(result.view.viewId, viewId);
  assert.equal(result.lease, lease);
  assert.equal(result.generation, 4);
  assert.equal(result.snapshot.revision, 7);
});

test('terminal_open refreshes capabilities after cold-start before building create params', async () => {
  const sessionId = randomUUID();
  const operationId = randomUUID();
  const lease = randomUUID();
  const viewId = randomUUID();
  const sess = makeSession(sessionId);
  const acquiredControl = makeControl({ owner: 'agent', agent: 'tester', generation: 2 });
  const snap = makeSnapshot(makeSession(sessionId, { control: acquiredControl }), { revision: 4 });
  const view = { viewId, sessionId, ownerId: randomUUID(), kind: 'window', state: 'attached', primary: true, readOnly: false, viewerPid: 9010 };

  const { calls, callRpc } = createMockRpc({
    info: (_params, options) => {
      if (!options?.autoStart) {
        return {
          brokerRunning: false,
          protocol: 3,
          capabilities: { methods: ['info', 'create', 'open', 'acquire', 'snapshot'], observe: ['change', 'text', 'quiet', 'exit', 'delta'] },
        };
      }
      return makeInfo(['create.autoAttach', 'create.holdOnExit', 'list.context', 'acquire.includeSnapshot']);
    },
    create: params => {
      assert.equal(params.attach, true);
      assert.deepEqual(params.attachOptions, { requestId: `create:${operationId}` });
      assert.equal(params.holdOnExit, 'always');
      assert.equal(params.remoteTask, 'cold-start check');
      assert.equal(params.target, 'root@10.8.149.176');
      return { ...sess, view };
    },
    acquire: params => {
      assert.equal(params.includeSnapshot, true);
      return { session: sessionId, lease, control: acquiredControl, snapshot: snap };
    },
  });

  const result = await terminalOpen({
    operationId,
    holdOnExit: 'always',
    remoteTask: 'cold-start check',
    target: 'root@10.8.149.176',
    acquire: true,
  }, { callRpc, agent: 'tester', compact: false });

  assert.deepEqual(calls.map(c => c.method), ['info', 'info', 'create', 'acquire']);
  assert.equal(Boolean(calls[0].options?.autoStart), false);
  assert.equal(calls[1].options?.autoStart, true);
  assert.equal(result.session.id, sessionId);
  assert.equal(result.view.viewId, viewId);
  assert.equal(result.lease, lease);
  assert.equal(result.snapshot.revision, 4);
});

test('terminal_open attach failure preserves PTY without rollback (thrown and state=failed)', async () => {
  const sessionId = randomUUID();
  const sess = makeSession(sessionId);
  const lease = randomUUID();
  const acquiredControl = makeControl({ owner: 'agent', agent: 'tester', generation: 2 });
  const snap = makeSnapshot(makeSession(sessionId, { control: acquiredControl }));

  const thrownMock = createMockRpc({
    info: () => makeInfo(),
    create: () => sess,
    open: () => { throw new BridgeError('LAUNCH_FAILED', 'Windows Terminal could not start.'); },
    acquire: () => ({ session: sessionId, lease, control: acquiredControl }),
    snapshot: () => snap,
  });
  const res1 = await terminalOpen({ acquire: true }, { callRpc: thrownMock.callRpc, agent: 'tester' });
  assert.equal(res1.session.id, sessionId);
  assert.equal(res1.session.status, 'running');
  assert.deepEqual(res1.attachError, { code: 'LAUNCH_FAILED', message: 'Windows Terminal could not start.' });
  assert.equal(res1.lease, lease);
  assert.equal(res1.snapshot.revision, snap.revision);
  assert.ok(!thrownMock.calls.some(c => c.method === 'close' || c.method === 'forget'));

  const failedView = {
    viewId: randomUUID(), sessionId, ownerId: randomUUID(),
    kind: 'window', state: 'failed', primary: false, readOnly: false, viewerPid: null, reason: 'LAUNCH_FAILED',
  };
  const resolvedMock = createMockRpc({
    info: () => makeInfo(),
    create: () => sess,
    open: () => failedView,
  });
  const res2 = await terminalOpen({ attach: true }, { callRpc: resolvedMock.callRpc, agent: 'tester' });
  assert.equal(res2.session.id, sessionId);
  assert.equal(res2.view.state, 'failed');
  assert.equal(res2.attachError.code, 'LAUNCH_FAILED');
  assert.ok(!resolvedMock.calls.some(c => c.method === 'close' || c.method === 'forget'));
});

test('terminal_open acquire failure returns partial success without killing PTY', async () => {
  const sessionId = randomUUID();
  const sess = makeSession(sessionId);
  const view = { viewId: randomUUID(), sessionId, ownerId: randomUUID(), kind: 'window', state: 'attached', primary: true, readOnly: false, viewerPid: 9100 };

  const { calls, callRpc } = createMockRpc({
    info: () => makeInfo(),
    create: () => sess,
    open: () => view,
    acquire: () => { throw new BridgeError('HUMAN_CONTROL', 'The human has control.'); },
  });

  const res = await terminalOpen({ acquire: true }, { callRpc, agent: 'tester' });
  assert.equal(res.session.id, sessionId);
  assert.equal(res.view.viewId, view.viewId);
  assert.deepEqual(res.acquireError, { code: 'HUMAN_CONTROL', message: 'The human has control.' });
  assert.equal(res.lease, undefined);
  assert.ok(!calls.some(c => c.method === 'close' || c.method === 'forget'));
});

test('terminal_run full flow with releaseAfter=true on baseline and capability-enhanced brokers', async () => {
  const sessionId = randomUUID();
  const lease = randomUUID();
  const sess = makeSession(sessionId);
  const acquiredControl = makeControl({ owner: 'agent', agent: 'tester', generation: 3 });
  const beforeSnap = makeSnapshot(makeSession(sessionId, { control: acquiredControl }), { revision: 10 });
  const afterSnap = makeSnapshot(makeSession(sessionId, { control: acquiredControl }), {
    revision: 12,
    lines: ['user@host:~$ echo hi', 'hi', 'user@host:~$ '],
  });

  const baseMock = createMockRpc({
    info: () => makeInfo(),
    acquire: () => ({ session: sessionId, lease, control: acquiredControl }),
    snapshot: () => beforeSnap,
    input: params => {
      assert.equal(params.expectRevision, 10);
      assert.deepEqual(params.observe, { quietMs: 350, timeoutMs: 15000 });
      return { submitted: true, session: sessionId, beforeRevision: 10, revision: 12, reason: 'quiet', snapshot: afterSnap };
    },
    release: params => {
      assert.equal(params.session, sessionId);
      assert.equal(params.lease, lease);
      return makeControl({ generation: 4 });
    },
  });

  const baseRes = await terminalRun({ session: 'demo', line: 'echo hi', releaseAfter: true }, {
    callRpc: baseMock.callRpc, agent: 'tester', compact: true,
  });
  assert.deepEqual(baseMock.calls.map(c => c.method), ['info', 'acquire', 'snapshot', 'input', 'release']);
  assert.equal(baseRes.ok, true);
  assert.equal(baseRes.reason, 'quiet');
  assert.equal(baseRes.released, true);
  assert.equal(baseRes.lease, undefined);
  assert.equal(baseRes.control.owner, 'available');
  assert.deepEqual(baseRes.snapshot.modes, {});

  const fastMock = createMockRpc({
    info: () => makeInfo(['acquire.includeSnapshot', 'input.afterEcho', 'input.settleQuietMs']),
    acquire: params => {
      assert.equal(params.includeSnapshot, true);
      return { session: sessionId, lease, control: acquiredControl, snapshot: beforeSnap };
    },
    input: params => {
      assert.deepEqual(params.observe, { text: 'DONE', afterEcho: true, settleQuietMs: 250, timeoutMs: 5000 });
      return { submitted: true, session: sessionId, beforeRevision: 10, revision: 12, reason: 'matched', snapshot: afterSnap };
    },
    release: () => makeControl({ generation: 4 }),
  });

  const fastRes = await terminalRun({
    session: sessionId,
    line: 'echo DONE',
    observe: { text: 'DONE', afterEcho: true, settleQuietMs: 250, timeoutMs: 5000 },
    releaseAfter: true,
  }, { callRpc: fastMock.callRpc, agent: 'tester', compact: false });
  assert.deepEqual(fastMock.calls.map(c => c.method), ['info', 'acquire', 'input', 'release']);
  assert.equal(fastRes.ok, true);
  assert.equal(fastRes.reason, 'matched');
  assert.equal(fastRes.released, true);
  assert.equal(fastRes.snapshot.modes.mouseTracking, 'none');
});

test('terminal_run returns immediately on BUSY and HUMAN_CONTROLLED without preempting', async () => {
  const sessionId = randomUUID();
  for (const code of ['BUSY', 'AGENT_CONTROL', 'HUMAN_CONTROLLED', 'HUMAN_CONTROL']) {
    const { calls, callRpc } = createMockRpc({
      info: () => makeInfo(),
      acquire: () => { throw new BridgeError(code, `Blocked: ${code}`); },
    });
    const res = await terminalRun({ session: sessionId, line: 'pwd', releaseAfter: true }, { callRpc, agent: 'tester' });
    assert.equal(res.ok, false);
    assert.equal(res.code, code);
    assert.equal(res.released, false);
    assert.deepEqual(calls.map(c => c.method), ['info', 'acquire']);
  }
});

test('terminal_run refuses ALTERNATE_BUFFER with 0 keystrokes sent', async () => {
  const sessionId = randomUUID();
  const lease = randomUUID();
  const control = makeControl({ owner: 'agent', agent: 'tester', generation: 2 });
  const altSnap = makeSnapshot(makeSession(sessionId, { control }), { buffer: 'alternate', revision: 8 });

  // Auto-acquired + releaseAfter=true releases cleanly and never calls input.
  const autoMock = createMockRpc({
    info: () => makeInfo(),
    acquire: () => ({ session: sessionId, lease, control }),
    snapshot: () => altSnap,
    release: () => makeControl({ generation: 3 }),
  });
  const resAuto = await terminalRun({ session: sessionId, line: 'ls', releaseAfter: true }, { callRpc: autoMock.callRpc, agent: 'tester' });
  assert.equal(resAuto.ok, false);
  assert.equal(resAuto.code, 'ALTERNATE_BUFFER');
  assert.equal(resAuto.revision, 8);
  assert.equal(resAuto.released, true);
  assert.equal(resAuto.lease, undefined);
  assert.deepEqual(autoMock.calls.map(c => c.method), ['info', 'acquire', 'snapshot', 'release']);

  // Caller-supplied lease stays untouched even when releaseAfter=true.
  const callerMock = createMockRpc({
    info: () => makeInfo(),
    snapshot: () => makeSnapshot(makeSession(sessionId, { control }), {
      revision: 9,
      modes: { ...makeSnapshot(makeSession(sessionId)).modes, alternate: true },
    }),
  });
  const resCaller = await terminalRun({ session: sessionId, lease, generation: 2, line: 'ls', releaseAfter: true }, { callRpc: callerMock.callRpc, agent: 'tester' });
  assert.equal(resCaller.ok, false);
  assert.equal(resCaller.code, 'ALTERNATE_BUFFER');
  assert.equal(resCaller.lease, lease);
  assert.equal(resCaller.generation, 2);
  assert.equal(resCaller.released, false);
  assert.deepEqual(callerMock.calls.map(c => c.method), ['info', 'snapshot']);
});

test('terminal_run refuses PASSWORD_PROMPT and non-running session with 0 keystrokes sent', async () => {
  const sessionId = randomUUID();
  const lease = randomUUID();
  const control = makeControl({ owner: 'agent', agent: 'tester', generation: 2 });

  const pwSnap = makeSnapshot(makeSession(sessionId, { control }), {
    revision: 14,
    lines: ['Connecting to 10.8.149.17...', '[sudo] password for root: ', ''],
    cursor: { col: 26, row: 1, visible: true },
  });
  const pwMock = createMockRpc({
    info: () => makeInfo(),
    acquire: () => ({ session: sessionId, lease, control }),
    snapshot: () => pwSnap,
  });
  const pwRes = await terminalRun({ session: sessionId, line: 'whoami' }, { callRpc: pwMock.callRpc, agent: 'tester' });
  assert.equal(pwRes.ok, false);
  assert.equal(pwRes.code, 'PASSWORD_PROMPT');
  assert.equal(pwRes.revision, 14);
  assert.equal(pwRes.lease, lease);
  assert.equal(pwRes.released, false);
  assert.deepEqual(pwMock.calls.map(c => c.method), ['info', 'acquire', 'snapshot']);

  const exitedSnap = makeSnapshot(makeSession(sessionId, { status: 'exited', control }), { revision: 15 });
  const exitMock = createMockRpc({
    info: () => makeInfo(),
    snapshot: () => exitedSnap,
  });
  const exitRes = await terminalRun({ session: sessionId, lease, line: 'whoami' }, { callRpc: exitMock.callRpc, agent: 'tester' });
  assert.equal(exitRes.ok, false);
  assert.equal(exitRes.code, 'SESSION_EXITED');
  assert.deepEqual(exitMock.calls.map(c => c.method), ['info', 'snapshot']);
});

test('terminal_run retains lease and never replays on STATE_UNKNOWN, LEASE_REVOKED, HUMAN_CONTROLLED, and timeout', async () => {
  const sessionId = randomUUID();
  const lease = randomUUID();
  const operationId = randomUUID();
  const control = makeControl({ owner: 'agent', agent: 'tester', generation: 5 });
  const snap = makeSnapshot(makeSession(sessionId, { control }), { revision: 20 });

  for (const code of ['STATE_UNKNOWN', 'HUMAN_CONTROLLED', 'LEASE_REVOKED']) {
    const { calls, callRpc } = createMockRpc({
      info: () => makeInfo(),
      acquire: () => ({ session: sessionId, lease, control }),
      snapshot: () => snap,
      input: () => { throw new BridgeError(code, `Input failed: ${code}`); },
    });
    const res = await terminalRun({ session: sessionId, line: 'rm -rf /tmp/never', operationId, releaseAfter: true }, {
      callRpc, agent: 'tester',
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, code);
    assert.equal(res.operationId, operationId);
    assert.equal(res.lease, lease);
    assert.equal(res.released, false);
    assert.equal(res.snapshot.revision, 20);
    assert.equal(calls.filter(c => c.method === 'input').length, 1);
    assert.equal(calls.filter(c => c.method === 'release').length, 0);
  }

  const timeoutSnap = makeSnapshot(makeSession(sessionId, { control }), { revision: 21, lines: ['still running...'] });
  const timeoutMock = createMockRpc({
    info: () => makeInfo(),
    acquire: () => ({ session: sessionId, lease, control }),
    snapshot: () => snap,
    input: () => ({ submitted: true, session: sessionId, beforeRevision: 20, revision: 21, reason: 'timeout', snapshot: timeoutSnap }),
  });
  const timeoutRes = await terminalRun({ session: sessionId, line: 'sleep 30', releaseAfter: true }, {
    callRpc: timeoutMock.callRpc, agent: 'tester',
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.code, 'TIMEOUT');
  assert.equal(timeoutRes.submitted, true);
  assert.equal(timeoutRes.reason, 'timeout');
  assert.equal(timeoutRes.lease, lease);
  assert.equal(timeoutRes.released, false);
  assert.equal(timeoutRes.snapshot.revision, 21);
  assert.equal(timeoutMock.calls.filter(c => c.method === 'input').length, 1);
  assert.equal(timeoutMock.calls.filter(c => c.method === 'release').length, 0);
});

test('terminal_run rejects afterEcho and settleQuietMs with UNSUPPORTED_CAPABILITY before acquiring or typing', async () => {
  const sessionId = randomUUID();
  for (const observe of [
    { text: 'OK', afterEcho: true, timeoutMs: 3000 },
    { text: 'OK', settleQuietMs: 250, timeoutMs: 3000 },
  ]) {
    const { calls, callRpc } = createMockRpc({
      info: () => makeInfo(),
    });
    const res = await terminalRun({ session: sessionId, line: 'echo OK', observe, releaseAfter: true }, {
      callRpc, agent: 'tester',
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'UNSUPPORTED_CAPABILITY');
    assert.deepEqual(calls.map(c => c.method), ['info']);
  }
});

test('real broker MCP integration: terminal_open + terminal_run + guardrails', async () => {
  await isolated(async ({ cli, env, info }) => {
    const clients = [];
    async function connectMcp(...args) {
      const client = new Client({ name: 'composite-mcp-test', version: '1' });
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [cliPath, 'mcp', ...args], cwd, env,
      }));
      clients.push(client);
      return client;
    }
    async function callTool(client, name, args = {}, expectError = false) {
      const res = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(res.isError), expectError, `${name}: ${res.content[0]?.text}`);
      return JSON.parse(res.content[0].text);
    }

    try {
      const reader = await connectMcp('--compact');
      const readNames = (await reader.listTools()).tools.map(t => t.name);
      assert.equal(readNames.length, 10);
      assert.ok(!readNames.includes('terminal_open'));
      assert.ok(!readNames.includes('terminal_run'));

      const writer = await connectMcp('--compact', '--allow-write', '--agent', 'composite-it');
      const writeNames = (await writer.listTools()).tools.map(t => t.name);
      assert.equal(writeNames.length, 22);
      assert.ok(writeNames.includes('terminal_open'));
      assert.ok(writeNames.includes('terminal_run'));

      const windows = process.platform === 'win32';
      const opened = await callTool(writer, 'terminal_open', {
        name: 'composite-shell',
        program: windows ? 'cmd.exe' : '/bin/sh',
        args: windows ? ['/d', '/q'] : [],
        attach: false,
        acquire: true,
        includeSnapshot: true,
        compact: false,
      });
      assert.equal(opened.session.status, 'running');
      assert.equal(opened.view, undefined);
      assert.ok(opened.lease);
      assert.equal(opened.generation, opened.control.generation);
      assert.equal(opened.snapshot.id, opened.session.id);
      assert.equal(opened.snapshot.modes.mouseTracking, 'none');

      // Release initial lease so terminal_run exercises the full 1-turn acquire -> snapshot -> input -> release cycle.
      await callTool(writer, 'terminal_release', { session: opened.session.id, lease: opened.lease });

      const marker = 'COMPOSITE_RUN_' + randomUUID().slice(0, 8);
      const ran = await callTool(writer, 'terminal_run', {
        session: opened.session.id,
        line: windows ? `echo ${marker}` : `printf '%s\\n' ${marker}`,
        observe: { text: marker, timeoutMs: 8000 },
        releaseAfter: true,
      });
      assert.equal(ran.ok, true);
      assert.equal(ran.submitted, true);
      assert.equal(ran.reason, 'matched');
      assert.equal(ran.released, true);
      assert.equal(ran.lease, undefined);
      const outputLines = ran.snapshot.lines ?? ran.snapshot.lineBlocks ?? [];
      assert.ok(JSON.stringify(outputLines).includes(marker));

      const afterRun = await callTool(writer, 'terminal_snapshot', { session: opened.session.id });
      assert.equal(afterRun.control.owner, 'available');

      // Unsupported capability rejection on baseline broker via MCP.
      const unsupported = await callTool(writer, 'terminal_run', {
        session: opened.session.id,
        line: 'echo nope',
        observe: { text: 'nope', afterEcho: true, timeoutMs: 2000 },
      }, true);
      assert.equal(unsupported.ok, false);
      assert.equal(unsupported.code, 'UNSUPPORTED_CAPABILITY');

      // Real alternate-buffer TUI refusal with 0 keystrokes sent and clean release.
      const tui = await callTool(writer, 'terminal_open', {
        name: 'composite-tui',
        program: process.execPath,
        args: ['test/tui-fixture.js'],
        attach: false,
      });
      assert.ok((await cli('wait', tui.session.id, '--text', 'BRIDGE_TUI_READY')).matched);
      const refused = await callTool(writer, 'terminal_run', {
        session: tui.session.id,
        line: 'echo should-not-type',
        releaseAfter: true,
      }, true);
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'ALTERNATE_BUFFER');
      assert.equal(refused.released, true);
      assert.equal((await cli('read', tui.session.id)).control.owner, 'available');

      await cli('close', opened.session.id);
      await cli('close', tui.session.id);

      // Verify real cold-start capability refresh via MCP when broker is offline.
      await cli('stop');
      await waitForExit(info.health.pid);
      const offline = await callTool(writer, 'terminal_info');
      assert.equal(offline.brokerRunning, false);
      const coldOpened = await callTool(writer, 'terminal_open', {
        name: 'composite-cold',
        program: windows ? 'cmd.exe' : '/bin/sh',
        args: windows ? ['/d', '/q'] : [],
        attach: false,
        acquire: true,
      });
      assert.equal(coldOpened.session.status, 'running');
      assert.ok(coldOpened.lease);
      assert.equal(coldOpened.snapshot.id, coldOpened.session.id);
      await cli('close', coldOpened.session.id);
    } finally {
      for (const client of clients) await client.close();
    }
  });
});
