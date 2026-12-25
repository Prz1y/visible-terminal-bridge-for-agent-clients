import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { cwd, isolated } from './wire.js';

// A raw PTY counter makes retries observable independently of broker receipts.
const program = `
  let count = 0;
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', data => {
    for (const ch of data) {
      if (/[A-Z]/.test(ch)) console.log('COUNT_' + (++count) + '_' + ch);
    }
  });
  console.log('COUNTER_READY');
`;
await isolated(async ({ peer, hello, info }) => {
  const login = async (role = 'agent') => {
    const client = await peer();
    const identity = await client.call('hello', { ...hello, role });
    assert.equal(identity.brokerInstanceId, info.brokerInstanceId);
    assert.equal(identity.pid, info.health.pid);
    return client;
  };
  const first = await login(), second = await login();
  const { id: session, pid } = await first.call('create', { program: process.execPath, args: ['-e', program], cwd });
  console.log('broker', info.health.pid, info.brokerInstanceId, 'pty', pid);
  const seen = async text => {
    const { matched, snapshot } = await second.call('wait', { session, text, timeoutMs: 5000 });
    assert.ok(matched, 'Missing ' + text);
    assert.equal(snapshot.pid, pid);
    return snapshot;
  };
  await seen('COUNTER_READY');
  const owner = { session, agent: 'wire' };
  const { lease, control } = await first.call('acquire', owner);
  await second.denied('AGENT_CONTROL', 'acquire', owner);
  const generation = control.generation;
  const operationId = 'a' + randomUUID().slice(1);
  const request = { session, lease, generation, operationId, text: 'A' };
  const receipts = await Promise.all([first.call('input', request), second.call('input', request)]);
  assert.deepEqual(receipts[0], receipts[1]);
  const reformatted = { ...request, operationId: operationId.toUpperCase() };
  assert.ok((await second.call('input', reformatted)).submitted);
  assert.equal((await second.call('operation-status', { session, operationId: reformatted.operationId })).state, 'submitted');
  await first.denied('OPERATION_CONFLICT', 'input', { ...reformatted, text: 'D' });
  await seen('COUNT_1_A');
  await first.denied('OPERATION_CONFLICT', 'input', { ...request, text: 'B' });
  await first.denied('STALE_INSTANCE', 'input', { ...request, operationId: randomUUID() }, { brokerInstanceId: randomUUID() });
  const dropped = { ...request, operationId: randomUUID(), text: 'B' };
  first.socket.write(JSON.stringify({ id: 900, method: 'input', params: dropped }) + '\n');
  await seen('COUNT_2_B');
  first.socket.destroy(); // discard the unread receipt, then reconnect
  const fresh = await login();
  let status;
  for (let i = 0; i < 100; ++i) {
    status = await fresh.call('operation-status', { session, operationId: dropped.operationId });
    if (status.state !== 'sent') break;
    await delay(10);
  }
  assert.equal(status.state, 'submitted');
  await fresh.call('input', dropped);
  const beforeC = await fresh.call('snapshot', { session });
  const unrelated = await fresh.call('input', { ...request, operationId: randomUUID(), text: 'C',
    observe: { text: 'COUNT_2_B', timeoutMs: 250 } });
  assert.equal(unrelated.reason, 'timeout');
  await seen('COUNT_3_C');
  assert.equal((await fresh.call('wait', { session, afterRevision: beforeC.revision,
    text: 'COUNT_2_B', timeoutMs: 100 })).reason, 'timeout');
  assert.ok((await fresh.call('wait', { session, afterRevision: beforeC.revision,
    text: 'COUNT_3_C', timeoutMs: 100 })).matched);
  console.log('PASS concurrent retry, lost reply, conflicting content and stale instance, exactly A B C');

  const person = await login('human'), another = await login('human');
  const opening = await login('human');
  const pendingView = await opening.call('attach', { session, viewerPid: process.pid, cols: 100, rows: 30 });
  const target = { viewId: pendingView.viewId };
  for (const [action, params] of [['human-input', { text: 'X' }], ['human-takeover', {}],
    ['human-private', { active: true }], ['human-grant', {}], ['resize', { cols: 44, rows: 14 }]]) {
    await opening.denied('VIEW_NOT_READY', action, { ...target, ...params });
  }
  assert.equal((await fresh.call('snapshot', { session })).control.generation, generation);
  await opening.call('detach', target);
  console.log('PASS an unfinished viewer handshake cannot revoke a lease or submit input');
  const view = async client => {
    const { viewId } = await client.call('attach', { session, cols: 100, rows: 30 });
    return { viewId };
  };
  // A native guard also applies to a stale or independently implemented viewer.
  const guarded = await login('human');
  const { viewId, autoTakeover } = await guarded.call('attach', { session, cols: 100, rows: 30, autoTakeover: false });
  assert.equal(autoTakeover, false);
  await guarded.denied('TAKEOVER_REQUIRED', 'human-input', { viewId, text: 'X' });
  await guarded.denied('TAKEOVER_REQUIRED', 'human-private', { viewId, active: true });
  assert.equal((await fresh.call('snapshot', { session })).control.generation, generation);
  await guarded.call('detach', { viewId });
  const left = await view(person), right = await view(another);
  assert.equal((await fresh.call('snapshot', { session })).control.generation, generation);
  await person.call('human-input', { ...left, text: 'D' });
  await another.denied('HUMAN_CONTROL', 'human-input', { ...right, text: 'X' });
  await fresh.denied('LEASE_REVOKED', 'input', { session, lease, text: 'X' });
  await person.call('detach', left);
  assert.ok((await fresh.call('snapshot', { session })).control.disconnected);
  await fresh.denied('HUMAN_CONTROL', 'acquire', owner);
  await another.call('human-takeover', right);
  await another.call('human-input', { ...right, text: 'E' });
  await another.call('human-grant', right);
  const next = await fresh.call('acquire', owner);
  const updated = { session, lease: next.lease, generation: next.control.generation };
  await fresh.denied('SCREEN_REQUIRED', 'input', { ...updated, text: 'X' });
  const snapshot = await seen('COUNT_5_E');
  await fresh.call('input', { ...updated, text: 'F', expectRevision: snapshot.revision });
  await seen('COUNT_6_F');
  process.kill(pid, 0);
  console.log('PASS two real manual viewers, takeover, disconnect, explicit handoff and read before input');

  await fresh.denied('LEASE_REVOKED', 'renew', { ...updated, generation });
  const renewed = await fresh.call('renew', { ...updated, ttlMs: 1000 });
  assert.equal(renewed.generation, updated.generation);
  await delay(Math.max(0, Date.parse(renewed.expiresAt) - Date.now() + 1));
  await fresh.denied('LEASE_REVOKED', 'input', { ...updated, text: 'X' });
  const reacquired = await fresh.call('acquire', owner);
  assert.notEqual(reacquired.lease, next.lease);
  await fresh.call('release', { session, lease: reacquired.lease });
  console.log('PASS actual expiry, stale generation, reacquire and release');

  const manual = await guarded.call('attach', { session, cols: 100, rows: 30, autoTakeover: false });
  const key = { viewId: manual.viewId };
  await guarded.call('human-input', { ...key, text: 'G' });
  assert.equal((await seen('COUNT_7_G')).control.owner, 'human');
  await guarded.call('human-grant', key);
  const writer = await fresh.call('acquire', owner);
  await seen('COUNT_7_G');
  await guarded.denied('TAKEOVER_REQUIRED', 'human-input', { ...key, text: 'X' });
  await fresh.call('input', { session, lease: writer.lease, text: 'H' });
  assert.equal((await seen('COUNT_8_H')).control.generation, writer.control.generation);
  await guarded.call('human-takeover', key);
  await fresh.denied('LEASE_REVOKED', 'input', { session, lease: writer.lease, text: 'X' });
  await guarded.call('human-input', { ...key, text: 'I' });
  await seen('COUNT_9_I');
  await guarded.call('human-grant', key);
  assert.equal((await fresh.call('snapshot', { session })).control.owner, 'available');
  console.log('PASS idle first key, guarded agent lease, explicit takeover and no deferred bytes');

  const chats = [randomUUID(), randomUUID()];
  await fresh.denied('INVALID_PARAMS', 'acquire', { ...owner, conversationId: 'bad' });
  const contenders = await Promise.all([fresh, second].map((client, i) =>
    client.request('acquire', { ...owner, conversationId: chats[i] })));
  const winner = contenders.findIndex(reply => reply.result);
  assert.ok(winner >= 0);
  assert.equal(contenders[1 - winner].error?.code, 'AGENT_CONTROL');
  const acquired = contenders[winner].result;
  const mine = { session, conversationId: chats[winner] };
  const other = { session, conversationId: chats[1 - winner] };
  const proof = { ...mine, lease: acquired.lease };
  const pending = { ...proof, text: 'J' };
  const reconnected = await login();
  const observer = await login('observer');
  await reconnected.denied('AGENT_CONTROL', 'acquire', { ...owner, ...mine });
  await reconnected.denied('AGENT_CONTROL', 'close', { ...owner, ...proof, ...other, confirm: true });
  await reconnected.denied('AGENT_CONTROL', 'close', { ...owner, lease: acquired.lease, confirm: true });
  await observer.call('snapshot', mine);
  await second.call('snapshot', other);
  await second.call('wait', { ...other, text: 'COUNT_9_I', timeoutMs: 5000 });
  await reconnected.denied('SCREEN_REQUIRED', 'input', pending);
  assert.ok((await reconnected.call('wait', { ...mine, text: 'COUNT_9_I', timeoutMs: 5000 })).matched);
  await reconnected.call('input', pending);
  const current = await seen('COUNT_10_J');
  assert.ok(!JSON.stringify([current, contenders[1 - winner], acquired.control]).includes(mine.conversationId));
  await reconnected.call('release', proof);
  const successor = await second.call('acquire', { ...owner, ...other });
  const cmd = { ...other, lease: successor.lease, text: 'K' };
  await reconnected.call('snapshot', mine);
  await second.denied('SCREEN_REQUIRED', 'input', cmd);
  await second.call('snapshot', other);
  await second.call('input', cmd);
  await seen('COUNT_11_K');
  await guarded.call('human-takeover', key);
  await reconnected.denied('LEASE_REVOKED', 'input', pending);
  console.log('PASS one winner per grant, reconnect, scoped handoff reads and close, human priority');

  // An outstanding read from this very chat must not count for a lease
  // acquired later. Ping establishes that wait was admitted under human control.
  const old = await login();
  old.socket.write([
    { id: 901, method: 'wait', params: { ...mine, text: 'no such marker', timeoutMs: 750 } },
    { id: 902, method: 'ping', params: {} },
  ].map(request => JSON.stringify(request) + '\n').join(''));
  assert.equal((await old.receive()).id, 902);
  await guarded.call('human-grant', key);
  const leaseAfterWait = await reconnected.call('acquire', { ...owner, ...mine });
  const blind = { ...mine, lease: leaseAfterWait.lease, text: 'L' };
  const stale = await old.receive();
  assert.equal(stale.result.reason, 'timeout');
  assert.equal(stale.result.snapshot.control.generation, leaseAfterWait.control.generation);
  await reconnected.denied('SCREEN_REQUIRED', 'input', blind);
  await reconnected.call('snapshot', mine);
  await reconnected.call('input', blind);
  await seen('COUNT_12_L');
  console.log('PASS an old wait cannot acknowledge a later acquisition by the same conversation');

  // acquire({ includeSnapshot: true }) satisfies SCREEN_REQUIRED atomically
  // after a previous holder, while omitting it still enforces SCREEN_REQUIRED.
  await reconnected.call('release', { ...mine, lease: leaseAfterWait.lease });
  const atomic = await reconnected.call('acquire', { ...owner, ...mine, includeSnapshot: true });
  assert.equal(atomic.snapshot.pid, pid);
  assert.equal(atomic.snapshot.control.generation, atomic.control.generation);
  await reconnected.call('input', {
    ...mine, lease: atomic.lease, expectRevision: atomic.snapshot.revision, text: 'M',
  });
  await seen('COUNT_13_M');
  await reconnected.call('release', { ...mine, lease: atomic.lease });
  console.log('PASS acquire.includeSnapshot satisfies SCREEN_REQUIRED atomically with returned revision');

  // 10 consecutive short commands on an echoed interactive PTY with delayed
  // prompt rendering: 0 SCREEN_CHANGED retries with afterEcho+settleQuietMs and quietMs.
  const echoShell = `
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    let buf = '';
    process.stdout.write('SHELL_READY\\r\\n$ ');
    process.stdin.on('data', data => {
      for (const ch of data) {
        if (ch === '\\r' || ch === '\\n') {
          const line = buf;
          buf = '';
          process.stdout.write('\\r\\n');
          const out = line.startsWith('echo ') ? line.slice(5) : line;
          setTimeout(() => process.stdout.write(out + '\\r\\n'), 15);
          setTimeout(() => process.stdout.write('$ '), 45);
        } else {
          buf += ch;
          process.stdout.write(ch);
        }
      }
    });
  `;
  const { id: echoSession } = await fresh.call('create', { program: process.execPath, args: ['-e', echoShell], cwd });
  assert.ok((await fresh.call('wait', { session: echoSession, text: 'SHELL_READY', timeoutMs: 5000 })).matched);
  // Seed a previous holder so SCREEN_REQUIRED is active for the next acquisition.
  const seed = await fresh.call('acquire', { session: echoSession, agent: 'seed' });
  await fresh.call('release', { session: echoSession, lease: seed.lease });
  const held = await fresh.call('acquire', { session: echoSession, agent: 'burst', includeSnapshot: true });
  let rev = held.snapshot.revision;
  for (let i = 1; i <= 10; i++) {
    const mark = 'ECHO_MARK_' + i;
    const res = await fresh.call('input', {
      session: echoSession, lease: held.lease, expectRevision: rev,
      line: 'echo ' + mark,
      observe: { text: mark, afterEcho: true, settleQuietMs: 200, timeoutMs: 5000 },
    });
    assert.equal(res.reason, 'matched', 'command ' + i);
    assert.ok(res.snapshot.lines.join('\n').includes(mark));
    rev = res.snapshot.revision;
  }
  for (let i = 1; i <= 10; i++) {
    const mark = 'QUIET_MARK_' + i;
    const res = await fresh.call('input', {
      session: echoSession, lease: held.lease, expectRevision: rev,
      line: 'echo ' + mark,
      observe: { quietMs: 250, timeoutMs: 5000 },
    });
    assert.equal(res.reason, 'quiet', 'quiet command ' + i);
    assert.ok(res.snapshot.lines.join('\n').includes(mark));
    rev = res.snapshot.revision;
  }
  await fresh.call('close', { session: echoSession, lease: held.lease, agent: 'burst', confirm: true });
  console.log('PASS 10 consecutive short commands with afterEcho+settleQuietMs and 10 with quietMs, 0 SCREEN_CHANGED');
});

// A broker-wide opt-out protects even a manual client with no preference.
await isolated(async ({ peer, hello, file, cli }) => {
  const agent = await peer();
  await agent.call('hello', hello);
  const launch = { program: process.execPath, args: ['-e', program], cwd, operationId: randomUUID() };
  const { id: session } = await agent.call('create', launch);
  assert.ok((await agent.call('wait', { session, text: 'COUNTER_READY' })).matched);
  const human = await peer();
  await human.call('hello', { ...hello, role: 'human' });
  const { viewId, autoTakeover } = await human.call('attach', { session, cols: 100, rows: 30 });
  assert.equal(autoTakeover, false);
  const short = await agent.call('acquire', { session, agent: 'guard-check', ttlMs: 1000 });
  await human.denied('TAKEOVER_REQUIRED', 'human-input', { viewId, text: 'X' });
  const offset = file('clock-offset');
  await writeFile(offset, '-60000', { flag: 'wx' });
  try {
    await delay(1150);
    assert.equal((await agent.call('list'))[0].control.owner, 'available');
    await agent.denied('LEASE_REVOKED', 'input', { session, lease: short.lease, text: 'X' });
  } finally { await unlink(offset); }
  await human.call('human-input', { viewId, text: 'Y' });
  assert.ok((await agent.call('wait', { session, text: 'COUNT_1_Y' })).matched);
  console.log('PASS broker opt-out with unconfigured viewer and ordinary input after lease expiry');
  await human.call('human-grant', { viewId });
  const { lease } = await agent.call('acquire', { session, agent: 'clock', ttlMs: 1800000 });
  await agent.call('snapshot', { session });
  const action = { session, lease, text: 'A', operationId: randomUUID() };
  await agent.call('input', action);
  await writeFile(offset, '360000', { flag: 'wx' });
  try {
    const status = await agent.call('operation-status', { session, operationId: action.operationId });
    assert.equal(status.state, 'submitted');
    await agent.call('input', action);
    await agent.call('input', { session, lease, text: 'B' });
    assert.ok((await agent.call('wait', { session, text: 'COUNT_3_B', timeoutMs: 3000 })).matched);
  } finally { await unlink(offset); }
  await cli('close', session);
  await cli('forget', session);
  await writeFile(offset, '360000', { flag: 'wx' });
  try {
    await agent.denied('SESSION_NOT_FOUND', 'create', launch);
    assert.deepEqual(await agent.call('list'), []);
  } finally { await unlink(offset); }
  console.log('PASS lease, input receipt and forgotten launch survive wall-clock changes');
}, { VTB_AUTO_TAKEOVER: '0', NODE_OPTIONS: '--import=' + new URL('./clock-fixture.js', import.meta.url).href });
