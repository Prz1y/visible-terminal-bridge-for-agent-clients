import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cliPath, cwd, exec, isolated, isolatedEnvironment, waitForExit } from './wire.js';

const fixture = [
  "const fs = require('node:fs'); const base = process.argv[1];",
  "let marker = 0; const output = text => process.stdout.write(text + '\\r\\n');",
  "fs.writeFileSync(base + '.input', '');",
  "process.stdin.setRawMode(true); process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', data => {",
  "  fs.appendFileSync(base + '.input', data);",
  "  if (data.includes('POOL_GATE_START')) output('POOL_BLOCK_PARSER');",
  "});",
  "output('POOL_READY');",
  "setInterval(() => {",
  "  if (fs.existsSync(base + '.marker-' + (marker + 1))) output('POOL_MARK_' + ++marker);",
  "}, 15);",
].join('\n');

async function eventually(check, message, timeoutMs = 15000) {
  const deadline = performance.now() + timeoutMs;
  do {
    if (await check()) return;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail(message);
}

function waiting(client, method) {
  return [...client.requests.values()].some(request => request.method === method);
}

async function adapterChecks(pool, invokeOnClient, session, base) {
  const { lease, control: { generation } } = await pool.invoke('acquire', { session, agent: 'pool-test', ttlMs: 120000 });
  const writer = { session, lease, generation };
  await assert.rejects(pool.invoke('input', { ...writer, text: 'blind' }), { code: 'SCREEN_REQUIRED' });

  // Every slot has a genuine broker wait in flight. A queued write and each
  // cancelled observation must be disposed without granting a handoff ack.
  const waits = Array.from({ length: 8 }, () => ({ abort: new AbortController() }));
  for (const item of waits) {
    item.done = pool.withClient({ signal: item.abort.signal }, async client => {
      item.client = client;
      return invokeOnClient(client, 'wait', { session, text: 'POOL_MARK_1', timeoutMs: 30000 },
        { signal: item.abort.signal, timeoutMs: 33000 });
    }).then(() => 'completed', error => error.code);
  }
  await eventually(() => waits.every(item => item.client && waiting(item.client, 'wait')), 'Eight waits did not reach the broker');
  assert.equal(new Set(waits.map(item => item.client)).size, 8);
  const queuedAbort = new AbortController(), queuedId = randomUUID();
  const queuedWrite = pool.invoke('input', { ...writer, operationId: queuedId, text: 'POOL_QUEUED_CANCEL' },
    { signal: queuedAbort.signal });
  queuedAbort.abort();
  await assert.rejects(queuedWrite, { code: 'DISCONNECTED' });
  for (const item of waits) item.abort.abort();
  assert.deepEqual(await Promise.all(waits.map(item => item.done)), Array(8).fill('DISCONNECTED'));
  await eventually(() => waits.every(item => item.client.peer.closed), 'Cancelled wait sockets remained open');
  await fs.writeFile(base + '.marker-1', 'go');
  await eventually(async () => (await pool.invoke('events', { session })).snapshot.lines.some(line => line.includes('POOL_MARK_1')),
    'The synthetic terminal did not emit the handoff marker');
  assert.equal((await pool.invoke('operation-status', { session, operationId: queuedId })).state, 'unknown');
  assert.ok(!(await fs.readFile(base + '.input', 'utf8')).includes('POOL_QUEUED_CANCEL'));
  await assert.rejects(pool.invoke('input', { ...writer, text: 'still blind' }), { code: 'SCREEN_REQUIRED' });
  console.log('PASS cancelled queued input and eight in-flight waits do not submit input or acknowledge handoff');

  const { snapshot } = await pool.invoke('events', { session });
  const observers = Array.from({ length: 2 }, () => ({ abort: new AbortController() }));
  for (const item of observers) {
    item.done = pool.withClient({ signal: item.abort.signal }, async client => {
      item.client = client;
      return invokeOnClient(client, 'events', { session, since: snapshot.revision, generation, timeoutMs: 30000 },
        { signal: item.abort.signal });
    }).then(value => value, error => error.code);
  }
  await eventually(() => observers.every(({ client }) => client && client.listenerCount('event') > 0 && !client.requests.size),
    'Overlapping subscriptions did not finish registration');
  assert.notEqual(observers[0].client, observers[1].client);
  observers[0].abort.abort();
  assert.equal(await observers[0].done, 'DISCONNECTED');
  await eventually(() => observers[0].client.peer.closed, 'Cancelled subscription socket remained open');
  await fs.writeFile(base + '.marker-2', 'go');
  assert.equal((await observers[1].done).reason, 'event');
  assert.ok(!observers[1].client.peer.socket.destroyed);
  await assert.rejects(pool.invoke('input', { ...writer, text: 'still blind' }), { code: 'SCREEN_REQUIRED' });
  console.log('PASS cancelling one subscription leaves the other alive, without acknowledging handoff');

  let borrowed;
  for (let i = 0; i < 3; i++) {
    await pool.withClient({}, async client => {
      if (borrowed) assert.equal(client, borrowed);
      else borrowed = client;
      assert.equal((await invokeOnClient(client, 'events', { session })).reason, 'current');
    });
  }
  // Simulate loss of the cleanup acknowledgement on a real subscription.
  await pool.withClient({}, async client => {
    const request = client.request;
    client.request = (method, ...args) => method === 'unsubscribe' ? Promise.reject(new Error('Fixture cleanup failure')) :
      request.call(client, method, ...args);
    try {
      assert.equal((await invokeOnClient(client, 'events', { session })).reason, 'current');
      assert.ok(client.peer.socket.destroyed);
    } finally { client.request = request; }
  });
  const next = await pool.withClient({}, client => invokeOnClient(client, 'events', { session }));
  assert.equal(next.reason, 'current');
  console.log('PASS persistent subscriptions are removed before reuse, and failed cleanup drops the connection');

  // Even when a callback catches a local RPC timeout, the broker may still
  // have an outstanding wait. This connection must be discarded.
  let timedOut;
  await pool.withClient({}, async client => {
    timedOut = client;
    await assert.rejects(client.request('wait', { session, text: 'POOL_NEVER_MATCH', timeoutMs: 30000 }, 15),
      { code: 'REQUEST_TIMEOUT' });
  });
  assert.ok(timedOut.peer.socket.destroyed);
  await assert.rejects(pool.invoke('input', { ...writer, text: 'still blind' }), { code: 'SCREEN_REQUIRED' });
  console.log('PASS a locally timed-out request cannot leave outstanding work on a reusable socket');

  await pool.invoke('snapshot', { session });
  let peak = 0;
  const active = new Set();
  const flood = Array.from({ length: 70 }, () => pool.withClient({}, async client => {
    assert.ok(!active.has(client), 'Two invocations borrowed one connection');
    active.add(client);
    peak = Math.max(peak, active.size);
    try { return await invokeOnClient(client, 'wait', { session, text: 'POOL_NEVER_MATCH', timeoutMs: 80 }, { timeoutMs: 5000 }); }
    finally { active.delete(client); }
  }));
  const operationId = randomUUID();
  const submitted = pool.invoke('input', { ...writer, operationId, text: 'POOL_SATURATED_WRITE' });
  assert.ok((await Promise.all(flood)).every(result => result.reason === 'timeout'));
  assert.equal(peak, 8);
  assert.equal((await submitted).operationId, operationId);
  assert.equal((await pool.invoke('operation-status', { session, operationId })).state, 'submitted');
  await eventually(async () => (await fs.readFile(base + '.input', 'utf8')).includes('POOL_SATURATED_WRITE'), 'Input did not reach PTY');
  assert.equal((await fs.readFile(base + '.input', 'utf8')).split('POOL_SATURATED_WRITE').length - 1, 1);
  console.log('PASS 70 overlapping reads and a write use at most eight independently borrowed connections');

  // A test-only parser checkpoint holds actual output from the synthetic
  // PTY. The broker must cancel a genuinely queued input while a separate
  // invocation keeps waiting on its own connection.
  const background = new AbortController();
  let backgroundClient;
  const backgroundWait = pool.withClient({ signal: background.signal }, client => {
    backgroundClient = client;
    return invokeOnClient(client, 'wait', { session, text: 'POOL_NEVER_MATCH', timeoutMs: 30000 },
      { signal: background.signal, timeoutMs: 33000 });
  }).then(() => 'completed', error => error.code);
  try {
    await eventually(() => backgroundClient && waiting(backgroundClient, 'wait'), 'Sibling wait did not start');
    await pool.invoke('input', { ...writer, text: 'POOL_GATE_START' });
    await eventually(async () => await fs.readFile(base + '.gate-ready', 'utf8').catch(() => '') === 'ready',
      'Synthetic output parser gate did not start');
    const operationId = randomUUID(), abort = new AbortController();
    const marker = 'POOL_PENDING_' + operationId;
    let pendingClient;
    const pending = pool.withClient({ signal: abort.signal }, client => {
      pendingClient = client;
      return invokeOnClient(client, 'input', { ...writer, operationId, text: marker }, { signal: abort.signal });
    }).then(() => 'completed', error => error.code);
    await eventually(async () => (await pool.invoke('operation-status', { session, operationId })).state === 'queued',
      'The broker did not queue the input behind the parser gate');
    assert.notEqual(pendingClient, backgroundClient);
    abort.abort();
    assert.equal(await pending, 'DISCONNECTED');
    await eventually(() => pendingClient.peer.closed, 'Cancelled write socket remained open');
    assert.ok(waiting(backgroundClient, 'wait'));
    await fs.writeFile(base + '.gate-release', 'go');
    await eventually(async () => (await pool.invoke('operation-status', { session, operationId })).state === 'cancelled',
      'The queued broker write was not cancelled');
    assert.ok(!(await fs.readFile(base + '.input', 'utf8')).includes(marker), 'Cancelled pending write reached the PTY');
  } finally {
    await fs.writeFile(base + '.gate-release', 'go');
    background.abort();
    await backgroundWait;
  }
  await pool.invoke('release', { session, lease });
  console.log('PASS a broker-queued write is cancelled without disturbing a sibling request or reaching the PTY');
}

async function admin(runtime, ...args) {
  const { stdout } = await exec(process.execPath, [cliPath, ...args], {
    cwd, env: isolatedEnvironment(runtime), windowsHide: true, timeout: 30000,
  });
  return JSON.parse(stdout);
}

async function delegatedChecks(pool, invokeOnClient, session, principalId) {
  const first = await pool.invoke('info');
  assert.equal(first.access.principalId, principalId);
  const readers = Array.from({ length: 2 }, () => ({}));
  for (const item of readers) {
    item.done = pool.withClient({}, client => {
      item.client = client;
      return invokeOnClient(client, 'wait', { session, text: 'POOL_NEVER_MATCH', timeoutMs: 30000 }, { timeoutMs: 33000 });
    }).then(() => 'completed', error => error.code);
  }
  await eventually(() => readers.every(item => item.client && waiting(item.client, 'wait')), 'Delegated waits did not start');
  await admin(process.env.VTB_RUNTIME_DIR, 'rotate', principalId);
  assert.ok((await Promise.all(readers.map(item => item.done))).every(code => code === 'STATE_UNKNOWN' || code === 'DISCONNECTED'));
  await eventually(() => readers.every(item => item.client.peer.closed), 'Rotated sockets remained open');
  const rotated = await pool.invoke('info');
  assert.equal(rotated.access.principalId, principalId);
  assert.equal(rotated.brokerInstanceId, first.brokerInstanceId);
  let fresh;
  await pool.withClient({}, client => { fresh = client; });
  await admin(process.env.VTB_RUNTIME_DIR, 'revoke', principalId);
  await eventually(() => fresh.peer.closed, 'Revoked socket remained open');
  await assert.rejects(pool.invoke('list'), { code: 'AUTHENTICATION_FAILED' });
  console.log('PASS rotation reconnects under the same principal and revocation invalidates every pooled connection');
}

async function coldChecks(pool) {
  const offline = await pool.invoke('info', {}, { compact: true });
  assert.equal(offline.brokerRunning, false);
  assert.equal(offline.compact, true);
  const list = pool.invoke('list').then(() => 'unexpected', error => error.code);
  const cancelled = new AbortController();
  const unwanted = pool.invoke('create', { name: 'cancelled-create', program: process.execPath },
    { autoStart: true, signal: cancelled.signal });
  cancelled.abort();
  await assert.rejects(unwanted, { code: 'DISCONNECTED' });
  const make = name => pool.invoke('create', { name, program: process.execPath, args: ['test/tui-fixture.js'], cwd }, { autoStart: true });
  const [one, two, listError] = await Promise.all([make('pool-cold-1'), make('pool-cold-2'), list]);
  assert.notEqual(one.id, two.id);
  assert.equal(listError, 'BROKER_UNAVAILABLE');
  assert.deepEqual((await pool.invoke('list')).map(item => item.name).sort(), ['pool-cold-1', 'pool-cold-2']);
  const online = await pool.invoke('info');
  process.env.VTB_BROKER_INSTANCE_ID = randomUUID();
  await assert.rejects(pool.invoke('list'), { code: 'STALE_INSTANCE' });
  process.env.VTB_BROKER_INSTANCE_ID = online.brokerInstanceId;
  assert.equal((await pool.invoke('list')).length, 2);
  console.log('PASS cold read cannot poison concurrent autoStart, cancelled create stays absent, and reuse respects broker pin');
}

async function sshChecks(pool, invokeOnClient, createBridgePool, stall) {
  const first = await pool.invoke('info');
  assert.equal(first.transport, 'ssh');
  assert.equal(first.sshHost, 'pool-test-relay');
  let client;
  await pool.withClient({}, current => { client = current; });
  assert.equal(client.peer.socket.unref, undefined);
  const [session] = await pool.invoke('list');
  assert.ok(session);
  const pending = pool.withClient({}, current => {
    assert.equal(current, client);
    return invokeOnClient(current, 'wait', { session: session.id, text: 'POOL_NEVER_MATCH', timeoutMs: 30000 },
      { timeoutMs: 33000 });
  });
  await eventually(() => waiting(client, 'wait'), 'SSH wait did not start');
  pool.close();
  await assert.rejects(pending, { code: 'DISCONNECTED' });
  await eventually(() => client.peer.closed, 'SSH Duplex remained open');
  console.log('PASS real SSH adapter/relay stream reuse and shutdown over a synthetic local subprocess');

  for (const close of [false, true]) {
    const pendingPool = createBridgePool({ role: 'agent' });
    const abort = new AbortController();
    stall.next = true;
    stall.child = null;
    const opening = pendingPool.invoke('info', {}, { signal: abort.signal }).then(() => 'completed', error => error.code);
    try {
      await eventually(() => stall.child, 'The stalled SSH subprocess did not start');
      if (close) pendingPool.close();
      else abort.abort();
      assert.equal(await opening, 'DISCONNECTED');
      await eventually(() => stall.child.exitCode !== null || stall.child.signalCode !== null,
        'Cancelled SSH handshake left a subprocess running', 3000);
    } finally {
      pendingPool.close();
      if (stall.child && stall.child.exitCode === null && stall.child.signalCode === null) stall.child.kill();
    }
  }
  console.log('PASS caller cancellation and pool shutdown terminate a stalled SSH handshake promptly');
}

async function worker(mode, ...args) {
  const originalSpawn = childProcess.spawn;
  const stall = { next: false, child: null };
  if (mode === 'ssh') {
    // Exercise the unmodified SSH adapter and relay without an SSH host or
    // network traffic. Substitute only the external ssh process in this child.
    childProcess.spawn = (command, parameters, options) => {
      if (command !== 'ssh') return originalSpawn(command, parameters, options);
      if (stall.next) {
        stall.next = false;
        stall.child = originalSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], options);
        return stall.child;
      }
      return originalSpawn(process.execPath, [cliPath, 'relay'], { ...options, env: { ...options.env,
        VTB_RUNTIME_DIR: process.env.VTB_RUNTIME_DIR, VTB_CREDENTIAL_FILE: process.env.POOL_TEST_SSH_CREDENTIAL } });
    };
    syncBuiltinESMExports();
  }
  const { createBridgePool, invokeOnClient } = await import('../src/adapter.js');
  const pool = createBridgePool({ role: 'agent' });
  try {
    if (mode === 'adapter') await adapterChecks(pool, invokeOnClient, ...args);
    else if (mode === 'delegated') await delegatedChecks(pool, invokeOnClient, ...args);
    else if (mode === 'cold') await coldChecks(pool);
    else if (mode === 'ssh') await sshChecks(pool, invokeOnClient, createBridgePool, stall);
    else assert.fail('Unknown pool worker');
  } finally {
    pool.close();
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
}

async function mcpChecks(env, session) {
  const client = new Client({ name: 'pool-test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cliPath, 'mcp', '--allow-write'], cwd, env }));
  const call = async (name, args = {}, options) => {
    const result = await client.callTool({ name: 'terminal_' + name, arguments: args }, undefined, options);
    assert.equal(Boolean(result.isError), false, name);
    return JSON.parse(result.content[0].text);
  };
  try {
    await call('list');
    const held = await call('acquire', { session });
    const writer = { session, lease: held.lease, generation: held.control.generation };
    const controllers = Array.from({ length: 8 }, () => new AbortController());
    const waits = controllers.map(abort => call('wait', { session, text: 'POOL_NEVER_MATCH', timeoutMs: 30000 },
      { signal: abort.signal }).then(() => 'completed', () => 'cancelled'));
    await delay(100);
    const readAbort = new AbortController(), writeAbort = new AbortController(), operationId = randomUUID();
    const read = call('snapshot', { session }, { signal: readAbort.signal });
    const write = call('input', { ...writer, operationId, text: 'POOL_MCP_CANCEL' }, { signal: writeAbort.signal });
    await delay(20);
    readAbort.abort();
    writeAbort.abort();
    await assert.rejects(read);
    await assert.rejects(write);
    for (const abort of controllers) abort.abort();
    assert.deepEqual(await Promise.all(waits), Array(8).fill('cancelled'));
    assert.ok((await call('list')).some(item => item.id === session));
    assert.equal((await call('operation_status', { session, operationId })).state, 'unknown');
    const blind = await client.callTool({ name: 'terminal_input', arguments: { ...writer, text: 'still blind' } });
    assert.ok(blind.isError);
    assert.equal(JSON.parse(blind.content[0].text).code, 'SCREEN_REQUIRED');
    await call('release', { session, lease: held.lease });
  } finally { await client.close(); }

  // SDK clients may force-kill a hung subprocess after closing stdin. Use a
  // raw stdio host here to verify an idle and actively waiting pool exits on
  // EOF on its own, while the broker and its PTY survive.
  const child = spawn(process.execPath, [cliPath, 'mcp'], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'close');
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const send = (method, params, notification = false) => {
    const request = { jsonrpc: '2.0', method, params };
    if (!notification) request.id = ++id;
    child.stdin.write(JSON.stringify(request) + '\n');
  };
  async function reply() {
    const line = await lines.next();
    assert.ok(!line.done, 'MCP process closed prematurely');
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    assert.equal(response.error, undefined);
    return response.result;
  }
  try {
    send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pool-eof', version: '1' } });
    await reply();
    send('notifications/initialized', {}, true);
    send('tools/call', { name: 'terminal_list', arguments: {} });
    assert.ok(!(await reply()).isError);
    send('tools/call', { name: 'terminal_wait', arguments: { session, text: 'POOL_NEVER_MATCH', timeoutMs: 30000 } });
    await delay(100);
    child.stdin.end();
    const [code, signal] = await Promise.race([exited, delay(5000, undefined, { ref: false }).then(() => assert.fail('MCP did not shut down on EOF'))]);
    assert.equal(code, 0);
    assert.equal(signal, null);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  console.log('PASS actual MCP cancellation and graceful stdio host shutdown');
}

if (process.argv[2]) await worker(...process.argv.slice(2));
else await isolated(async ({ env, cli, file, info, peer, hello }) => {
  const base = file('pool-fixture');
  const session = (await cli('new', '--name', 'pool', '--program', process.execPath, '--', '-e', fixture, base)).id;
  assert.ok((await cli('wait', session, '--text', 'POOL_READY')).matched);
  const human = await peer();
  await human.call('hello', { ...hello, role: 'human' });
  const { viewId } = await human.call('attach', { session, cols: 100, rows: 30 });
  await human.call('human-takeover', { viewId });
  await human.call('human-grant', { viewId });
  await human.call('detach', { viewId });
  human.socket.destroy();
  async function child(mode, settings, ...args) {
    try {
      const { stdout } = await exec(process.execPath, [fileURLToPath(import.meta.url), mode, ...args], {
        cwd, env: { ...env, ...settings }, windowsHide: true, timeout: 120000,
      });
      process.stdout.write(stdout);
    } catch (error) {
      process.stdout.write(error.stdout ?? '');
      process.stderr.write(error.stderr ?? '');
      throw error;
    }
  }
  try {
    await child('adapter', {}, session, base);
    await mcpChecks(env, session);
    const grant = await cli('grant', '--role', 'agent', '--name', 'pool-delegated', '--session', session, '--allow', 'read');
    await child('delegated', { VTB_CREDENTIAL_FILE: file('client-' + grant.principalId + '.json') }, session, grant.principalId);
    const remote = await cli('grant', '--role', 'agent', '--name', 'pool-relay', '--session', session, '--allow', 'read');
    try {
      await child('ssh', { VTB_SSH_HOST: 'pool-test-relay', POOL_TEST_SSH_CREDENTIAL: file('client-' + remote.principalId + '.json') });
    } finally { await cli('revoke', remote.principalId); }
  } finally {
    await fs.writeFile(base + '.gate-release', 'go');
    await eventually(async () => !(await cli('close', session)).pending, 'Fixture PTY did not close', 60000);
    for (const suffix of ['.input', '.gate-ready', '.gate-release', '.marker-1', '.marker-2']) await fs.unlink(base + suffix).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  await cli('stop');
  await waitForExit(info.health.pid);
  await child('cold', {});
}, { NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require "${fileURLToPath(new URL('./pool-parser.cjs', import.meta.url)).replaceAll('\\', '/')}"`].filter(Boolean).join(' ') });
