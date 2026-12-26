import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { cliPath, cwd, exec, isolated } from './wire.js';

const marker = () => randomBytes(16).toString('hex');
const digest = text => createHash('sha256').update(text).digest('hex');
const envProgram = `
  const value = process.env.TEST_VALUE;
  const valid = value && process.env.PATH && !process.env.VTB_CREDENTIAL_FILE &&
    !process.env.VTB_BROKER_INSTANCE_ID && !process.env.VTB_SSH_HOST &&
    !process.argv.concat(process.execArgv).some(arg => arg.includes(value)) &&
    require('node:crypto').createHash('sha256').update(value).digest('hex') === process.argv[1];
  console.log(valid ? value + ' ENV_READY' : 'FAILED');
`;
const interactive = `
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  let entered = '';
  process.stdin.on('data', data => {
    if (data === '!') return process.stdout.write(entered + ' PRINTED');
    if (data === '@') return process.stdout.write('\\x1b[3J\\x1b[2J\\x1b[H');
    entered += data;
    if (require('node:crypto').createHash('sha256').update(entered).digest('hex') === process.argv[1])
      process.stdout.write('ACCEPTED');
  });
  process.stdout.write('PASSWORD ');
`;

await isolated(async ({ peer, hello, info, file, env }) => {
  const evidence = [info];
  const login = async (role, credentials = {}) => {
    const c = await peer();
    const result = await c.call('hello', { ...hello, role, ...credentials });
    assert.equal(result.brokerInstanceId, info.brokerInstanceId);
    assert.equal(result.pid, info.health.pid);
    evidence.push(result);
    return c;
  };
  const admin = await login('control');
  const agent = await login('agent');
  const narrowed = await login('observer');
  const { principalId } = await admin.call('grant', { displayName: 'watcher', role: 'observer',
    permissions: ['read', 'history', 'attach'], sessions: '*', views: '*' });
  const delegated = JSON.parse(await fs.readFile(file('client-' + principalId + '.json'), 'utf8'));
  const observer = await login('observer', delegated);
  const start = async value => {
    const run = exec(process.execPath, [cliPath, 'secret', '--stdin'], { cwd, env, windowsHide: true, timeout: 12000 });
    run.child.stdin.end(value + '\n');
    const { stdout, stderr } = await run;
    const reply = JSON.parse(stdout);
    assert.ok(!stdout.includes(value) && !stderr.includes(value));
    return reply.ref;
  };
  const injected = marker(), ref = await start(injected);
  for (const c of [agent, narrowed]) {
    const status = await c.call('secret-status', { ref });
    assert.equal(status.state, 'available');
    evidence.push(status);
  }
  assert.equal((await observer.call('secret-status', { ref })).state, 'unknown');
  const privateLabel = marker();
  const create = { cwd, program: process.execPath, args: ['-e', envProgram, digest(injected)], envRefs: { TEST_VALUE: ref },
    creationContext: { target: privateLabel, remoteTask: privateLabel } };
  const created = await agent.call('create', create);
  console.log('broker', info.health.pid, info.brokerInstanceId, 'env PTY', created.pid);
  assert.ok(created.private);
  const target = { session: created.id };
  for (const c of [admin, agent, observer]) {
    const [item] = (await c.call('list', { creationContext: true })).filter(row => row.id === target.session);
    assert.ok(item.private && !('creationContext' in item));
  }
  const ready = await narrowed.call('wait', { ...target, text: 'ENV_READY', timeoutMs: 5000 });
  assert.ok(ready.matched && ready.snapshot.lines.join('').includes(injected));
  await agent.denied('INVALID_SECRET_REF', 'create', create);
  assert.equal((await agent.call('secret-status', { ref })).state, 'consumed');
  await observer.denied('PRIVATE_SESSION', 'snapshot', { ...target, history: 1000 });
  await observer.denied('PRIVATE_SESSION', 'wait', { ...target, text: 'ENV_READY' });
  await observer.denied('PRIVATE_SESSION', 'attach', { ...target, cols: 100, rows: 30 });
  evidence.push(created, await observer.call('list'), await observer.call('info'), observer.events);
  console.log('PASS stdin, real environment delivery and deliberate application print restricted to its recipient');

  const onceId = 'b' + randomUUID().slice(1), onceValue = marker(), secondValue = marker(), argvMarker = marker();
  const bound = await admin.call('secret', { operationId: onceId, name: 'TEST_VALUE', value: onceValue });
  const extra = await admin.call('secret', { operationId: onceId, name: 'SECOND', value: secondValue });
  const onceRequest = { cwd, program: process.execPath, args: ['-e', envProgram, digest(onceValue), argvMarker],
    operationId: onceId.toUpperCase(), envRefs: { TEST_VALUE: bound.ref, SECOND: extra.ref } };
  const agent2 = await login('agent');
  const [once, duplicate] = await Promise.all([agent.call('create', onceRequest),
    agent2.call('create', { ...onceRequest, envRefs: { SECOND: extra.ref, TEST_VALUE: bound.ref } })]);
  assert.equal(once.id, duplicate.id);
  assert.equal(once.pid, duplicate.pid);
  assert.ok((await narrowed.call('wait', { session: once.id, text: 'ENV_READY', timeoutMs: 5000 })).matched);
  assert.equal((await agent.call('create', { ...onceRequest, operationId: onceId })).id, once.id);
  assert.equal((await admin.call('secret-status', { ref: bound.ref })).state, 'consumed');
  assert.equal((await admin.call('secret-status', { ref: extra.ref })).state, 'consumed');
  const alternative = await admin.call('secret', { operationId: onceId, name: 'TEST_VALUE', value: marker() });
  await agent.denied('OPERATION_CONFLICT', 'create', { ...onceRequest,
    envRefs: { ...onceRequest.envRefs, TEST_VALUE: alternative.ref } });
  assert.equal((await admin.call('secret-status', { ref: alternative.ref })).state, 'available');
  await admin.call('revoke-secret', { ref: alternative.ref });
  evidence.push(once, duplicate);
  console.log('PASS concurrent and repeated private create consumes each reference once, conflict leaves other reference available');

  const operationId = randomUUID();
  const binding = { value: marker(), name: 'SCOPED', operationId, purpose: 'create-env' };
  await admin.denied('INVALID_PARAMS', 'secret', { ...binding, purpose: 'input' });
  const scoped = await admin.call('secret', binding);
  const request = { cwd: file('missing-directory'), operationId, envRefs: { SCOPED: scoped.ref } };
  await agent.denied('INVALID_SECRET_REF', 'create', { ...request, operationId: randomUUID() });
  await agent.denied('INVALID_SECRET_REF', 'create', { ...request, envRefs: { OTHER: scoped.ref } });
  await agent.denied('SPAWN_FAILED', 'create', request);
  await agent.denied('INVALID_SECRET_REF', 'create', request);
  assert.equal((await admin.call('secret-status', { ref: scoped.ref })).state, 'consumed');
  const revoked = await admin.call('secret', binding);
  await admin.call('revoke-secret', { ref: revoked.ref });
  assert.equal((await admin.call('secret-status', { ref: revoked.ref })).state, 'revoked');
  await agent.denied('INVALID_SECRET_REF', 'create', { ...request, envRefs: { SCOPED: revoked.ref } });
  const expiry = await admin.call('secret', { ...binding, ttlMs: 1000 });
  await delay(Math.max(0, Date.parse(expiry.expiresAt) - Date.now() + 1));
  await agent.denied('INVALID_SECRET_REF', 'create', { ...request, envRefs: { SCOPED: expiry.ref } });
  assert.equal((await admin.call('secret-status', { ref: expiry.ref })).state, 'expired');
  console.log('PASS purpose, operation, variable, revocation, expiry and failed spawn consumption');

  const entered = marker();
  const declared = { target: 'test target', remoteTask: 'test task' };
  const child = await agent.call('create', { cwd, program: process.execPath, args: ['-e', interactive, digest(entered)],
    captureOutput: true, creationContext: declared });
  const session = child.id;
  const attach = { session, cols: 100, rows: 30 };
  const prompt = await observer.call('wait', { session, text: 'PASSWORD', timeoutMs: 5000 });
  assert.deepEqual((await observer.call('list', { creationContext: true })).find(row => row.id === session).creationContext, declared);
  const beforePrivate = await observer.call('output', { session });
  assert.ok(beforePrivate.text.includes('PASSWORD'));
  assert.ok(prompt.matched);
  await observer.call('attach', attach);
  const human = await login('human');
  const { viewId } = await human.call('attach', attach);
  const input = text => human.call('human-input', { viewId, text, private: true });
  const latest = () => human.events.findLast(e => e.event === 'frame')?.frame;
  async function frame(test) {
    for (let i = 0; i < 200; i++) {
      await human.call('ping');
      if (latest() && test(latest())) return;
      await delay(25);
    }
    assert.fail('Expected a private viewer update.');
  }
  const content = f => f.rows.join('').replace(/\x1b\[[0-9;]*m/g, '').trim();
  const waiting = narrowed.denied('PRIVATE_SESSION', 'wait', { session, text: 'ACCEPTED', timeoutMs: 5000 });
  const owner = await human.call('human-private', { viewId, active: true });
  assert.ok(owner.private && owner.viewId === viewId);
  assert.ok(!('creationContext' in (await observer.call('list', { creationContext: true })).find(row => row.id === session)));
  await waiting;
  await input(entered);
  await frame(f => content(f).includes('ACCEPTED'));
  assert.ok(!content(latest()).includes(entered));
  await input('!');
  await frame(f => content(f).includes(entered));
  await human.denied('PRIVATE_RESIDUE', 'human-private', { viewId, active: false });
  await observer.denied('PRIVATE_SESSION', 'snapshot', { session, history: 1000 });
  await agent.denied('PRIVATE_SESSION', 'snapshot', { session });
  const reconnect = await login('observer', delegated);
  await reconnect.denied('PRIVATE_SESSION', 'attach', attach);
  await reconnect.denied('PRIVATE_SESSION', 'output', { session });
  await reconnect.denied('PRIVATE_SESSION', 'snapshot', { session, since: prompt.snapshot.revision });
  await input('@');
  await frame(f => content(f) === '');
  assert.equal((await human.call('human-private', { viewId, active: false })).private, false);
  assert.deepEqual((await observer.call('list', { creationContext: true })).find(row => row.id === session).creationContext, declared);
  const fresh = await reconnect.call('snapshot', { session, since: prompt.snapshot.revision });
  assert.equal(fresh.incremental, false);
  const afterPrivate = await reconnect.call('output', { session, after: beforePrivate.next });
  assert.ok(afterPrivate.gap && !afterPrivate.text.includes('PASSWORD'));
  evidence.push(afterPrivate);
  const broken = file('gap.vt');
  await assert.rejects(exec(process.execPath, [cliPath, 'output', session, '--save', broken, '--after', String(beforePrivate.next)],
    { cwd, env, windowsHide: true, timeout: 15000 }), err => JSON.parse(err.stderr).error.code === 'OUTPUT_GAP');
  await assert.rejects(fs.stat(broken), { code: 'ENOENT' });
  await human.call('human-grant', { viewId });
  const { lease } = await agent.call('acquire', { session, agent: 'private-check' });
  await observer.call('ping');
  evidence.push(fresh, await reconnect.call('snapshot', { session, history: 1000 }), await admin.call('list'),
    observer.events, narrowed.events, reconnect.events, await fs.readFile(file('broker.json'), 'utf8'),
    await fs.readFile(file('broker.log'), 'utf8'));
  for (const secret of [injected, entered, binding.value, onceValue, secondValue, argvMarker, privateLabel, hello.token, delegated.token,
    lease, ref, bound.ref, extra.ref, alternative.ref, scoped.ref, revoked.ref, expiry.ref]) {
    assert.ok(!JSON.stringify(evidence).includes(secret), 'Sensitive value in public output or diagnostics');
  }
  console.log('PASS private non-echo entry, malicious echo, live and reconnected observers, residue, fresh history and diagnostics');
});
