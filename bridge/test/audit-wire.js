import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { cwd, isolated } from './wire.js';

await isolated(async ({ file, hello, peer, info, env }) => {
  assert.ok(info.health.audit.metadata && info.health.audit.recording);
  const login = async (role, auth) => {
    const client = await peer();
    await client.call('hello', { ...hello, role, ...auth });
    return client;
  };
  const operator = await login('control');
  const fixture = { program: process.execPath, args: ['test/tui-fixture.js'], cwd, rows: 20, cols: 80 };
  const create = async () => {
    const { id: session, pid } = await operator.call('create', fixture);
    process.kill(pid, 0);
    assert.ok((await operator.call('wait', { session, text: 'BRIDGE_TUI_READY' })).matched);
    return session;
  };
  const session = await create();
  async function grant(permissions, role) {
    const { principalId } = await operator.call('grant', {
      role, permissions, sessions: [session], views: '*', displayName: 'test',
    });
    const credential = JSON.parse(await fs.readFile(file('client-' + principalId + '.json'), 'utf8'));
    return { client: await login(role, credential), ...credential };
  }
  const { client: writer, principalId: agentId, token } = await grant(['read', 'lease', 'input'], 'agent');
  const { client: auditor } = await grant(['read', 'audit'], 'observer');
  await writer.denied('FORBIDDEN', 'logs', { session });
  await auditor.denied('FORBIDDEN', 'logs', { session, recording: true });
  await auditor.denied('FORBIDDEN', 'logs', { session: randomUUID() });
  const viewer = await login('human');
  const { viewId } = await viewer.call('attach', { session, cols: 80, rows: 20 });
  const firstChat = randomUUID(), secondChat = randomUUID();
  const acquire = conversationId => writer.call('acquire', { session, agent: 'synthetic', conversationId });
  const { lease } = await acquire(firstChat);
  const operationId = randomUUID();
  await writer.call('input', { session, lease, operationId, keys: ['left'], conversationId: firstChat });
  assert.ok((await operator.call('wait', { session, text: 'BRIDGE_TUI_LEFT' })).matched);
  await viewer.call('human-takeover', { viewId });
  await viewer.call('human-grant', { viewId });
  const second = await acquire(secondChat);
  await writer.call('release', { session, lease: second.lease, conversationId: secondChat });
  await viewer.call('detach', { viewId });
  viewer.socket.end();
  const last = await acquire();
  await writer.call('snapshot', { session });
  await writer.call('input', { session, lease: last.lease, keys: ['ctrl-c'] });
  const ended = await operator.call('wait', { session, text: 'unreachable' });
  assert.equal(ended.reason, 'exited');
  writer.socket.end();
  const final = await operator.call('snapshot', { session, structured: true });
  async function committed(client, request) {
    const until = Date.now() + 5000;
    for (;;) {
      const page = await client.call('logs', request);
      assert.equal(page.status.error, null);
      if (!page.status.pending) return page;
      assert.ok(Date.now() < until, 'journal did not drain');
      await delay(10);
    }
  }
  const metadata = await committed(auditor, { session, limit: 100 });
  assert.ok(metadata.entries.every(entry => entry.event !== 'screen'));
  const actions = metadata.entries.filter(entry => entry.event === 'decision');
  assert.ok(actions.every(entry => !('conversationTag' in entry)), 'Legacy replies keep the original fields');
  const detailed = await committed(auditor, { session, limit: 100, details: true });
  const decisions = detailed.entries.filter(entry => entry.event === 'decision');
  const chats = decisions.filter(entry => entry.action === 'acquire').map(entry => entry.conversationTag);
  assert.match(chats[0], /^[0-9a-f]{16}$/);
  assert.match(chats[1], /^[0-9a-f]{16}$/);
  assert.notEqual(chats[0], chats[1]);
  assert.equal(chats[2], undefined);
  assert.ok(decisions.filter(e => e.operationId === operationId)
    .every(e => e.conversationTag === chats[0]));
  assert.equal(decisions.find(e => e.action === 'revoke' && e.reason === 'HUMAN_CONTROL').conversationTag, chats[0]);
  assert.equal(decisions.find(e => e.action === 'revoke' && e.reason === 'SESSION_EXITED').conversationTag, undefined);
  assert.equal(decisions.find(e => e.action === 'release').conversationTag, chats[1]);
  for (const value of [firstChat, secondChat, lease, second.lease]) assert.ok(!JSON.stringify(detailed).includes(value));
  assert.deepEqual(actions.filter(e => e.operationId === operationId).map(e => e.outcome), ['queued', 'sent', 'submitted']);
  assert.ok(actions.some(e => e.operationId === operationId && e.principalId === agentId));
  assert.ok(actions.some(e => e.action === 'takeover' && e.principalId === hello.principalId && e.viewId === viewId));
  for (const action of ['grant', 'release', 'revoke']) assert.ok(actions.some(e => e.action === action));
  for (const action of ['created', 'attached', 'detached', 'disconnected', 'exited']) {
    assert.ok(metadata.entries.some(e => e.action === action), action);
  }
  console.log('PASS live PTY, scoped grants, real connection, view, agent and human decision timeline');

  const timeline = [];
  let after = 0;
  for (;;) {
    const page = await committed(operator, { session, recording: true, limit: 3, after });
    assert.ok(!page.gap && page.entries.length <= 3);
    timeline.push(...page.entries);
    if (!page.more) break;
    assert.ok(page.next > after);
    after = page.next;
  }
  assert.ok(timeline.some(entry => entry.event === 'screen'));
  assert.ok(![lease, last.lease, token, hello.token].some(value => JSON.stringify(timeline).includes(value)));
  await operator.call('forget', { session });
  await auditor.denied('FORBIDDEN', 'logs', { session });
  const replay = spawn(process.execPath, ['src/replay.js'], { cwd, env, windowsHide: true, stdio: 'pipe' });
  let output = '';
  replay.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const exited = once(replay, 'close');
  replay.stdin.end(timeline.map(entry => JSON.stringify(entry) + '\n').join(''));
  assert.deepEqual(await exited, [0, null]);
  const frames = output.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.ok(frames.every(entry => !entry.gap));
  assert.deepEqual(frames.filter(entry => entry.screen).at(-1).screen.grid, final.grid);
  assert.deepEqual(await operator.call('list'), []);
  console.log('PASS paginated export replayed in a separate process after forgetting the PTY');

  const sensitive = await create();
  const human = await login('human');
  const { viewId: privateView } = await human.call('attach', { session: sensitive, cols: 80, rows: 20 });
  await operator.call('subscribe', { session: sensitive });
  await human.call('human-private', { viewId: privateView, active: true });
  const canary = 'private-' + randomUUID();
  await human.call('human-input', { viewId: privateView, text: canary + '\t', private: true });
  const deadline = Date.now() + 5000;
  while (!human.events.some(e => e.frame?.rows.join('').includes('BRIDGE_TUI_TAB'))) {
    assert.ok(Date.now() < deadline, 'private viewer did not receive fixture output');
    await delay(10);
    await human.call('ping');
  }
  await operator.denied('PRIVATE_SESSION', 'snapshot', { session: sensitive, history: 1 });
  await operator.denied('PRIVATE_SESSION', 'logs', { session: sensitive, recording: true });
  await human.denied('PRIVATE_RESIDUE', 'human-private', { viewId: privateView, active: false });
  const status = await committed(operator, { session: sensitive });
  assert.ok(status.entries.some(e => e.event === 'privacy' && e.action === 'pause'));
  const persisted = (await fs.readdir(info.runtimeDirectory)).filter(name => name.endsWith('.jsonl'));
  assert.ok(persisted.length);
  const values = [JSON.stringify(operator.events), JSON.stringify(status)];
  for (const name of persisted) values.push(await fs.readFile(file(name), 'utf8'));
  for (const value of values) assert.ok(!value.includes(canary) && !value.includes('BRIDGE_TUI_TAB'));
  await operator.call('close', { session: sensitive });
  console.log('PASS private real fixture output reached the human only, not history, subscribers, logs or exports');
}, { VTB_AUDIT: '1', VTB_RECORDING: '1' });
