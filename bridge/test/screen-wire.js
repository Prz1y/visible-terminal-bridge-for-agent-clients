import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cwd, isolated } from './wire.js';

await isolated(async ({ peer, hello }) => {
  const writer = await peer();
  await writer.call('hello', hello);
  const { id: session, pid } = await writer.call('create', {
    program: process.execPath, args: ['test/screen-fixture.js'], cwd, cols: 80, rows: 12,
  });
  process.kill(pid, 0);
  const { lease, control } = await writer.call('acquire', { session, agent: 'screen-test' });
  const observer = async () => {
    const client = await peer();
    await client.call('hello', { ...hello, role: 'observer', requireCapabilities: ['subscribe', 'unsubscribe'] });
    return client;
  };
  const fast = await observer(), slow = await observer();
  assert.ok((await fast.call('wait', { session, text: 'DEVICE_REPLY' })).matched);
  const { snapshot, subscriptionId } = await fast.call('subscribe', { session });
  assert.equal(snapshot.incremental, false);
  assert.equal(snapshot.buffer, 'alternate');
  assert.equal(snapshot.cursor.visible, false);
  assert.ok(snapshot.grid[0].runs.some(run => run.width === 2 && run.cells.includes('界')));
  assert.ok(snapshot.lines.join('').normalize().includes('界Aé'));
  assert.equal(snapshot.pid, pid);
  const passive = await slow.call('subscribe', { session });
  await fast.denied('SUBSCRIPTION_NOT_FOUND', 'unsubscribe', { subscriptionId: passive.subscriptionId });
  slow.socket.pause();
  const viewer = await observer();
  const { frame } = await viewer.call('attach', { session, cols: 22, rows: 5 });
  assert.deepEqual(frame.grid, snapshot.grid);
  assert.deepEqual(frame.size, { cols: 80, rows: 12 });
  assert.deepEqual(frame.control, control);
  console.log('PASS real PTY, rich TUI cells and device reply, passive viewer and initial subscription');

  const send = text => writer.call('input', { session, lease, text });
  await send('f');
  const result = await fast.call('wait', { session, text: 'FLOOD_END', timeoutMs: 15000 });
  assert.ok(result.matched);
  assert.deepEqual(result.snapshot.control, control);
  assert.deepEqual(result.snapshot.size, frame.size);
  assert.equal(result.snapshot.buffer, 'normal');
  const full = await fast.call('snapshot', { session, structured: true, since: snapshot.revision, history: 3 });
  assert.equal(full.history.length, 3);
  assert.equal(full.incremental, false);
  const another = await observer();
  await another.denied('STALE_INSTANCE', 'subscribe', { session, since: full.revision }, { brokerInstanceId: randomUUID() });
  const rejoined = await another.call('subscribe', { session, since: full.revision });
  assert.equal(rejoined.snapshot.baseRevision, full.revision);
  assert.deepEqual(rejoined.snapshot.changes, []);
  await fast.call('unsubscribe', { subscriptionId });
  fast.socket.destroy();
  slow.socket.destroy();
  console.log('PASS real flood with paused reader, unchanged writer and grid, bounded history, rejoin and stale guard');

  await send('q');
  const ended = await another.call('wait', { session, text: 'unreachable', timeoutMs: 10000 });
  assert.equal(ended.reason, 'exited');
  await another.call('ping');
  const events = another.events.filter(e => e.subscriptionId === rejoined.subscriptionId);
  assert.ok(events.some(e => e.kind === 'control' && e.info.control.owner === 'available'));
  const exit = events.find(e => e.kind === 'exited');
  assert.equal(exit.info.exit.exitCode, 0);
  assert.equal(exit.snapshot.revision, ended.snapshot.revision);
  assert.deepEqual(events.map(e => e.sequence), events.map((_, i) => i + 1));
  console.log('PASS control succession, ordered session events and terminal exit evidence');
});
