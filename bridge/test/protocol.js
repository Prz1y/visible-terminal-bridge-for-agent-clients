import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import Ajv from 'ajv/dist/2020.js';
import { cwd, exec, isolated } from './wire.js';

const schema = JSON.parse((await exec(process.execPath, ['src/schema.js'], { cwd })).stdout);
const ajv = new Ajv({ validateFormats: false });
ajv.addSchema(schema, 'vtb');
function conforms(key, message) {
  const validate = ajv.getSchema('vtb#/$defs/' + key);
  assert.ok(validate(message), key + ' ' + ajv.errorsText(validate.errors));
}

await isolated(async ({ cli, info, registration, peer, hello }) => {
  const c = await peer();
  await c.denied('AUTHENTICATION_FAILED', 'list');
  await c.denied('UNSUPPORTED_VERSION', 'hello', { token: hello.token, role: 'agent' });
  await c.denied('UNSUPPORTED_VERSION', 'hello', { ...hello, minProtocol: 1, maxProtocol: 1 });
  await c.denied('UNSUPPORTED_VERSION', 'hello', { ...hello, minProtocol: 2, maxProtocol: 2 });
  await c.denied('UNSUPPORTED_VERSION', 'hello', { ...hello, minProtocol: 4, maxProtocol: 5 });
  await c.denied('INVALID_PARAMS', 'hello', { ...hello, minProtocol: 4 });
  await c.denied('CAPABILITY_UNAVAILABLE', 'hello', { ...hello, requireCapabilities: ['missing'] });
  await c.denied('INVALID_PARAMS', 'hello', { ...hello, requireCapabilities: Array(65).fill('list') });
  await c.denied('AUTHENTICATION_FAILED', 'ping');
  const params = { ...hello, minProtocol: 1, maxProtocol: 3, requireCapabilities:
    ['snapshot', 'list', 'list.details', 'logs.details', 'input.handoff', 'acquire.includeSnapshot',
      'input.settleQuietMs', 'create.once', 'wait.fresh', 'create.autoAttach', 'create.holdOnExit'] };
  const guard = { brokerInstanceId: registration.brokerInstanceId };
  await c.denied('STALE_INSTANCE', 'hello', params, { brokerInstanceId: randomUUID() });
  conforms('request.hello', { id: 8, method: 'hello', params, ...guard });
  const reply = await c.request('hello', params, guard);
  conforms('success.hello', reply);
  assert.equal(reply.result.protocol, 3);
  assert.equal(reply.result.runtimeId, info.runtimeId);
  assert.equal(reply.result.brokerInstanceId, info.brokerInstanceId);
  assert.ok(reply.result.capabilities.includes('snapshot'));
  await c.denied('ALREADY_AUTHENTICATED', 'hello', hello);
  const discovery = await c.request('info');
  conforms('success.info', discovery);
  assert.deepEqual(discovery.result.capabilities.methods, reply.result.capabilities.filter(name => !name.includes('.')));
  assert.equal(info.transport, 'local');
  assert.deepEqual(info.capabilities.features, reply.result.capabilities.filter(name => name.includes('.')));
  const ping = await c.request('ping', {}, guard);
  conforms('success.ping', ping);
  assert.equal(ping.result.pid, registration.pid);
  assert.deepEqual(ping.result.health, info.health);
  console.log('PASS protocol 3 negotiation, v1/v2 refusal, capabilities and portable schema');

  const name = 'wire-终端';
  const monitor = await peer();
  await monitor.call('hello', { ...hello, lifecycleEvents: true });
  const creationContext = { target: '实验室-A', remoteTask: 'hardware validation' };
  const { id: session, pid } = await cli('new', '--name', name, '--program', process.execPath,
    '--target', creationContext.target, '--remote-task', creationContext.remoteTask, '--', 'test/tui-fixture.js');
  process.kill(pid, 0);
  assert.ok((await cli('wait', name, '--text', 'BRIDGE_TUI_READY')).matched);
  const list = await c.request('list');
  conforms('success.list', list);
  assert.equal(list.result[0].id, session);
  assert.ok(!('captureOutput' in list.result[0]) && !('recoveryMs' in list.result[0]));
  assert.ok(!('creationContext' in list.result[0]), 'legacy list must retain its response shape');
  const details = await c.request('list', { details: true });
  conforms('success.list', details);
  assert.equal(details.result[0].captureOutput, false);
  assert.equal(details.result[0].recoveryMs, 0);
  assert.deepEqual(list.result[0].createdBy, {
    principalId: hello.principalId, displayName: 'Local operator', role: 'control',
  });
  assert.deepEqual(details.result[0].createdBy, list.result[0].createdBy);
  const withContext = await c.request('list', { creationContext: true });
  conforms('success.list', withContext);
  assert.deepEqual(withContext.result[0].creationContext, creationContext);
  assert.deepEqual((await cli('--compact', 'list', '--creation-context'))[0].creationContext, creationContext);
  const screen = await c.request('snapshot', { session });
  conforms('success.snapshot', screen);
  assert.equal(screen.result.pid, pid);
  assert.ok(screen.result.lines.join('').includes('BRIDGE_TUI_READY'));
  assert.ok(!('creationContext' in screen.result));
  assert.equal(screen.result.sshConnection, 'unknown');
  assert.equal(screen.result.remoteTask, 'unknown');
  for (const label of ['', ' ', '\x1b[38:2:20:30:40mred', 'host\u202elabel', 'a\nother']) {
    await c.denied('INVALID_PARAMS', 'create', { creationContext: { target: label } });
  }
  await c.denied('INVALID_PARAMS', 'list', { creationContext: false });
  await c.denied('INVALID_PARAMS', 'list', null);
  await c.denied('INVALID_PARAMS', 'list', { status: 'bad' });
  await c.denied('INVALID_PARAMS', 'snapshot', { session, history: '0' });
  await c.denied('INVALID_PARAMS', 'acquire', { session: name, agent: 'test' });
  await c.denied('INVALID_PARAMS', 'acquire', { session, agent: 'test', history: 1 });
  await c.denied('INVALID_PARAMS', 'acquire', { session, agent: 'test', includeSnapshot: false, history: 1 });
  await c.denied('INVALID_PARAMS', 'close', { session: name });
  await c.denied('INVALID_PARAMS', 'create', { program: 'bad', extra: true });
  const create = ajv.getSchema('vtb#/$defs/request.create');
  for (const params of [{ attachOptions: {} }, { attach: false, attachOptions: {} }, { holdOnExit: 'bad' }]) {
    assert.equal(create({ id: 17, method: 'create', params }), false);
    await c.denied('INVALID_PARAMS', 'create', params);
  }
  conforms('request.create', { id: 17, method: 'create', params: { attach: true, attachOptions: { readOnly: true }, holdOnExit: 'always' } });
  await c.denied('INVALID_PARAMS', 'input', { session, lease: randomUUID(), line: '', text: '' });
  await c.denied('INVALID_PARAMS', 'input', { session, lease: randomUUID(), line: 'x', observe: { text: 'x', afterEcho: true } });
  await c.denied('INVALID_PARAMS', 'input', { session, lease: randomUUID(), line: 'x', observe: { text: 'x', settleQuietMs: 50 } });
  await c.denied('INVALID_PARAMS', 'input', { session, lease: randomUUID(), line: 'x', observe: { text: 'x', settleQuietMs: 2500 } });
  await c.denied('INVALID_PARAMS', 'input', { session, lease: randomUUID(), line: 'x', observe: { quietMs: 200, settleQuietMs: 200 } });
  await c.denied('INVALID_REQUEST', 'list', {}, { extra: true });
  await c.denied('STALE_INSTANCE', 'list', {}, { brokerInstanceId: randomUUID() });
  await c.denied('SESSION_NOT_FOUND', 'snapshot', { session: randomUUID() });
  await c.denied('UNKNOWN_METHOD', 'constructor');
  conforms('error', await c.request('unknown'));
  const agent = 'protocol';
  const plainAcquire = await c.request('acquire', { session, agent });
  conforms('success.acquire', plainAcquire);
  assert.ok(!('snapshot' in plainAcquire.result));
  const { lease } = plainAcquire.result;
  await c.denied('AGENT_CONTROL', 'acquire', { session, agent: 'other' });
  await c.denied('SCREEN_CHANGED', 'input', { session, lease, text: 'x', expectRevision: 999999 });
  await c.call('release', { session, lease });
  await c.denied('LEASE_REVOKED', 'release', { session, lease });
  const snapAcquireParams = { session, agent, includeSnapshot: true, history: 2 };
  conforms('request.acquire', { id: 90, method: 'acquire', params: snapAcquireParams });
  const snapAcquire = await c.request('acquire', snapAcquireParams);
  conforms('success.acquire', snapAcquire);
  assert.equal(snapAcquire.result.snapshot.pid, pid);
  assert.ok(Array.isArray(snapAcquire.result.snapshot.history));
  const obsInputParams = {
    session, lease: snapAcquire.result.lease, expectRevision: snapAcquire.result.snapshot.revision,
    keys: ['left'], observe: { text: 'BRIDGE_TUI_LEFT', settleQuietMs: 120, timeoutMs: 3000 },
  };
  conforms('request.input', { id: 91, method: 'input', params: obsInputParams });
  const obsInput = await c.request('input', obsInputParams);
  conforms('success.input', obsInput);
  assert.equal(obsInput.result.reason, 'matched');
  assert.equal(obsInput.result.settled, true);
  await c.call('release', { session, lease: snapAcquire.result.lease });
  console.log('PASS real PTY, exact IDs, errors, name resolution, control conflicts, acquire.includeSnapshot and observe options');

  // Coalesced requests complete out of order. A multi-byte scalar straddles two writes.
  const wait = { id: 101, method: 'wait', params: { session, text: '测试', timeoutMs: 150 } };
  const chunk = Buffer.from(JSON.stringify(wait) + '\n{"id":102,"method":"list","params":{}}\n');
  const split = chunk.indexOf('测') + 1;
  c.socket.write(chunk.subarray(0, split));
  c.socket.write(chunk.subarray(split));
  assert.equal((await c.receive()).id, 102);
  const timeout = await c.receive();
  assert.equal(timeout.id, 101);
  assert.equal(timeout.result.reason, 'timeout');
  const human = await peer();
  await human.call('hello', { ...hello, role: 'human' });
  const { viewId } = await human.call('attach', { session, cols: 81, rows: 22 });
  await human.denied('VIEW_NOT_FOUND', 'human-input', { viewId: randomUUID(), text: 'x' });
  await human.call('human-takeover', { viewId });
  await human.call('human-grant', { viewId });
  await human.call('detach', { viewId });
  assert.ok(human.events.filter(e => e.event === 'control').length >= 2);
  for (const [index, event] of human.events.entries()) {
    conforms('event', event);
    assert.equal(event.sequence, index + 1);
    assert.equal(event.runtimeId, info.runtimeId);
    assert.equal(event.brokerInstanceId, info.brokerInstanceId);
    assert.equal(event.sessionId, session);
    assert.equal(event.viewId, viewId);
  }
  console.log('PASS concurrent IDs, observation timeout, attached view binding and ordered events');

  const valid = '{"id":103,"method":"list","params":{}}';
  c.socket.write(valid.padEnd(8 * 1024 * 1024 - 1) + '\n');
  assert.equal((await c.receive()).id, 103);
  const badUtf8 = Buffer.concat([Buffer.from('{"id":104,"method":"'), Buffer.from([0xff]), Buffer.from('","params":{}}\n')]);
  const invalid = [
    '{\n', '{"id":false}\n', badUtf8,
    '界'.repeat(2800000), Buffer.alloc(8 * 1024 * 1024, 32),
    JSON.stringify(wait) + '\n' + JSON.stringify(wait) + '\n',
  ];
  for (const data of invalid) {
    const bad = await peer();
    await bad.call('hello', hello);
    const disconnected = new Promise(resolve => bad.socket.once('close', resolve));
    bad.socket.setTimeout(4000, () => assert.fail('Bad connection was not closed'));
    bad.socket.write(data);
    await disconnected;
    assert.equal((await c.call('snapshot', { session })).pid, pid);
  }
  console.log('PASS malformed JSON, UTF-8, byte limit, duplicate in-flight ID and isolation');
  await cli('close', name);
  await monitor.call('ping');
  assert.deepEqual(monitor.events.map(item => item.transition), ['created', 'attached', 'detached', 'closing', 'exited']);
  for (const [index, item] of monitor.events.entries()) {
    conforms('event', item);
    assert.equal(item.sequence, index + 1);
    assert.equal(item.brokerInstanceId, info.brokerInstanceId);
    assert.equal(item.sessionId, session);
    assert.equal(item.viewId, ['attached', 'detached'].includes(item.transition) ? viewId : null);
  }
  console.log('PASS guarded hello and ping, opt-in lifecycle order, instance and view identity');
});

await isolated(async ({ peer, hello, file }) => {
  const admin = await peer();
  await admin.call('hello', { ...hello, role: 'control' });
  const credential = async principalId => JSON.parse(await fs.readFile(file('client-' + principalId + '.json'), 'utf8'));
  const grant = async displayName => {
    const { principalId } = await admin.call('grant', { displayName, role: 'agent',
      permissions: ['create', 'read', 'forget'], sessions: [], views: [] });
    return credential(principalId);
  };
  const login = async credentials => {
    const client = await peer();
    await client.call('hello', { ...hello, ...credentials });
    return client;
  };
  // A ping behind create proves the broker received the submission even if
  // the caller disconnects without using its creation result.
  async function submitWithoutResult(client, request) {
    client.socket.write(JSON.stringify({ id: 1001, method: 'create', params: request }) + '\n' +
      JSON.stringify({ id: 1002, method: 'ping', params: {} }) + '\n');
    let reply = await client.receive();
    if (reply.id === 1001) {
      assert.ok(reply.result, reply.error?.code);
      reply = await client.receive();
    }
    assert.equal(reply.id, 1002);
    assert.ok(reply.result.running);
  }
  async function findCreated(name) {
    for (let i = 0; i < 200; ++i) {
      const sessions = (await admin.call('list')).filter(session => session.name === name);
      assert.ok(sessions.length <= 1);
      if (sessions.length) return sessions[0];
      await delay(25);
    }
    assert.fail('The submitted PTY was not registered.');
  }
  const credentials = await grant('creator');
  const a = await login(credentials);
  const a2 = await login(credentials);
  const b = await login(await grant('other creator'));
  const request = { program: process.execPath, args: ['test/tui-fixture.js'], operationId: 'a' + randomUUID().slice(1) };
  const [first, duplicate] = await Promise.all([a.call('create', request),
    a2.call('create', { operationId: request.operationId, args: request.args, program: request.program })]);
  assert.equal(first.id, duplicate.id);
  assert.equal(first.pid, duplicate.pid);
  const [entry] = await admin.call('list');
  assert.equal(entry.createdBy.displayName, 'creator');
  assert.equal(entry.createdBy.principalId, credentials.principalId);
  assert.equal((await a.call('create', { ...request, operationId: request.operationId.toUpperCase() })).id, first.id);
  assert.equal((await admin.call('list', { status: 'active' })).length, 1);
  await a.denied('OPERATION_CONFLICT', 'create', { ...request, cols: 99 });
  await a.denied('OPERATION_CONFLICT', 'create', { ...request, creationContext: { remoteTask: 'changed' } });
  assert.ok(!('creationContext' in (await admin.call('list', { creationContext: true }))[0]));
  await a.denied('SESSION_LIMIT', 'create', { ...request, operationId: randomUUID() });
  await admin.call('close', { session: first.id });

  // The same operation UUID under a different principal is independent.
  const independent = await b.call('create', request);
  assert.notEqual(independent.id, first.id);
  assert.equal((await a.call('create', request)).id, first.id);
  assert.deepEqual((await a.call('list')).map(session => session.id), [first.id]);
  assert.deepEqual((await b.call('list')).map(session => session.id), [independent.id]);
  await admin.call('close', { session: independent.id });
  await a.denied('SESSION_NOT_FOUND', 'create', request); // Retention evicted it.
  await b.call('forget', { session: independent.id });
  await b.denied('SESSION_NOT_FOUND', 'create', request);
  await b.denied('OPERATION_CONFLICT', 'create', { ...request, rows: 31 });
  assert.deepEqual(await admin.call('list'), []);
  console.log('PASS create deduplication, conflicting parameters, active capacity, principal scope and forgotten/evicted receipts');

  const lost = { ...request, name: 'lost-create-reply', operationId: randomUUID() };
  await a.denied('INVALID_NAME', 'create', { ...lost, name: randomUUID() });
  await submitWithoutResult(a, lost);
  a.socket.destroy();
  const retry = await login(credentials);
  const created = await retry.call('create', lost);
  assert.equal(created.id, (await findCreated(lost.name)).id);
  assert.deepEqual((await retry.call('list')).map(session => session.id), [created.id]);
  await admin.call('rotate', { principalId: credentials.principalId });
  const rotated = await login(await credential(credentials.principalId));
  assert.equal((await rotated.call('create', lost)).id, created.id);
  await admin.call('close', { session: created.id });
  console.log('PASS lost create reply, corrected prevalidation, reconnect and rotated credential');

  const racing = await grant('rotating creator');
  const original = await login(racing);
  const racingRequest = { ...request, name: 'rotating-create', operationId: randomUUID() };
  await submitWithoutResult(original, racingRequest);
  const scope = await admin.call('rotate', { principalId: racing.principalId });
  const racingSession = await findCreated(racingRequest.name);
  const fresh = await login(await credential(racing.principalId));
  assert.deepEqual((await fresh.call('list')).map(session => session.id), scope.sessions);
  if (scope.sessions.includes(racingSession.id)) {
    assert.equal((await fresh.call('create', racingRequest)).id, racingSession.id);
    console.log('PASS create completed before rotation, existing access preserved');
  } else {
    await fresh.denied('FORBIDDEN', 'create', racingRequest);
    console.log('PASS rotation during create withheld new scoped access');
  }
  await admin.call('close', { session: racingSession.id });

  const revoking = await grant('revoked creator');
  const revoked = await login(revoking);
  const revokedRequest = { ...request, name: 'revoked-create', operationId: randomUUID() };
  await submitWithoutResult(revoked, revokedRequest);
  await admin.call('revoke', { principalId: revoking.principalId });
  const revokedSession = await findCreated(revokedRequest.name);
  const invalid = await peer();
  await invalid.denied('AUTHENTICATION_FAILED', 'hello', { ...hello, ...revoking });
  await admin.call('close', { session: revokedSession.id });
  console.log('PASS submitted create remains registered after credential revocation');
}, { VTB_MAX_SESSIONS: '1', VTB_RETAIN_SESSIONS: '1' });
