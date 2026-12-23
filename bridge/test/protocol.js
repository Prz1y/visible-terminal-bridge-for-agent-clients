import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
  await c.denied('UNSUPPORTED_VERSION', 'hello', { ...hello, minProtocol: 3, maxProtocol: 4 });
  await c.denied('INVALID_PARAMS', 'hello', { ...hello, minProtocol: 3 });
  await c.denied('CAPABILITY_UNAVAILABLE', 'hello', { ...hello, requireCapabilities: ['missing'] });
  await c.denied('INVALID_PARAMS', 'hello', { ...hello, requireCapabilities: Array(65).fill('list') });
  await c.denied('AUTHENTICATION_FAILED', 'ping');
  const params = { ...hello, minProtocol: 1, maxProtocol: 3, requireCapabilities: ['snapshot', 'list'] };
  const guard = { brokerInstanceId: registration.brokerInstanceId };
  await c.denied('STALE_INSTANCE', 'hello', params, { brokerInstanceId: randomUUID() });
  conforms('request.hello', { id: 8, method: 'hello', params, ...guard });
  const reply = await c.request('hello', params, guard);
  conforms('success.hello', reply);
  assert.equal(reply.result.protocol, 2);
  assert.equal(reply.result.runtimeId, info.runtimeId);
  assert.equal(reply.result.brokerInstanceId, info.brokerInstanceId);
  assert.ok(reply.result.capabilities.includes('snapshot'));
  await c.denied('ALREADY_AUTHENTICATED', 'hello', hello);
  const discovery = await c.request('info');
  conforms('success.info', discovery);
  assert.deepEqual(discovery.result.capabilities.methods, reply.result.capabilities);
  const ping = await c.request('ping', {}, guard);
  conforms('success.ping', ping);
  assert.equal(ping.result.pid, registration.pid);
  assert.deepEqual(ping.result.health, info.health);
  console.log('PASS protocol negotiation, explicit v1 refusal, capabilities and portable schema');

  const name = 'wire-终端';
  const monitor = await peer();
  await monitor.call('hello', { ...hello, lifecycleEvents: true });
  const { id: session, pid } = await cli('new', '--name', name, '--program', process.execPath, '--', 'test/tui-fixture.js');
  process.kill(pid, 0);
  assert.ok((await cli('wait', name, '--text', 'BRIDGE_TUI_READY')).matched);
  const list = await c.request('list');
  conforms('success.list', list);
  assert.equal(list.result[0].id, session);
  const screen = await c.request('snapshot', { session });
  conforms('success.snapshot', screen);
  assert.equal(screen.result.pid, pid);
  assert.ok(screen.result.lines.join('').includes('BRIDGE_TUI_READY'));
  await c.denied('INVALID_PARAMS', 'list', null);
  await c.denied('INVALID_PARAMS', 'list', { status: 'bad' });
  await c.denied('INVALID_PARAMS', 'snapshot', { session, history: '0' });
  await c.denied('INVALID_PARAMS', 'acquire', { session: name, agent: 'test' });
  await c.denied('INVALID_PARAMS', 'close', { session: name });
  await c.denied('INVALID_PARAMS', 'create', { program: 'bad', extra: true });
  await c.denied('INVALID_PARAMS', 'input', { session, lease: randomUUID(), line: '', text: '' });
  await c.denied('INVALID_REQUEST', 'list', {}, { extra: true });
  await c.denied('STALE_INSTANCE', 'list', {}, { brokerInstanceId: randomUUID() });
  await c.denied('SESSION_NOT_FOUND', 'snapshot', { session: randomUUID() });
  await c.denied('UNKNOWN_METHOD', 'constructor');
  conforms('error', await c.request('unknown'));
  const agent = 'protocol';
  const { lease } = await c.call('acquire', { session, agent });
  await c.denied('AGENT_CONTROL', 'acquire', { session, agent: 'other' });
  await c.denied('SCREEN_CHANGED', 'input', { session, lease, text: 'x', expectRevision: 999999 });
  await c.call('release', { session, lease });
  await c.denied('LEASE_REVOKED', 'release', { session, lease });
  console.log('PASS real PTY, exact IDs, errors, name resolution and control conflicts');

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
