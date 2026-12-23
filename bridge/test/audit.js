import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Audit } from '../src/audit.js';
import { authorize } from '../src/access.js';
import { TerminalSession } from '../src/session.js';
import { Replay } from '../src/replay.js';
import { contract } from '../src/protocol.js';

const identity = { runtimeId: 'a'.repeat(24), brokerInstanceId: randomUUID() };
const principalId = randomUUID(), viewId = randomUUID();
const access = { principalId, views: '*', sessions: '*', permissions: ['read', 'history', 'audit', 'recording'] };
const canary = 'fixture-' + randomUUID();
const session = new TerminalSession({ name: canary, program: canary, rows: 4, cols: 24 });
session.pid = process.pid;
const params = { session: session.id, recording: true };
const write = async text => {
  session.enqueueOutput(text);
  await session.pending;
};

async function isolated(options, test) {
  const root = await fs.mkdtemp(path.join(process.cwd(), '.vtb-audit-test-'));
  const audit = new Audit(root, identity, { metadata: true, recording: false, ...options });
  try {
    await test(audit, root);
  } finally {
    await audit.close();
    for (const file of await fs.readdir(root)) {
      assert.match(file, /^audit-[a-f0-9-]{36}-[0-9]+\.jsonl$/);
      await fs.unlink(path.join(root, file));
    }
    await fs.rmdir(root);
  }
}

try {
  const reader = { access: { ...access, sessions: [session.id], permissions: ['read', 'audit'] } };
  authorize(reader, 'logs', { session: session.id });
  assert.throws(() => authorize(reader, 'logs', params), { code: 'FORBIDDEN' });
  assert.throws(() => authorize(reader, 'logs', { session: randomUUID() }), { code: 'FORBIDDEN' });
  await isolated({ metadata: false }, async (audit, root) => {
    audit.watch(session);
    audit.lifecycle(session, 'created');
    assert.equal(audit.status.pending, 0);
    assert.deepEqual(await fs.readdir(root), []);
    assert.equal(audit.query(params, access).status.recording, false);
  });
  console.log('PASS explicit grants, cross-session denial, disabled journal creates no files');

  await isolated({ segmentBytes: 1100, keep: 2 }, async (audit, root) => {
    for (let i = 0; i < 24; i++) audit.lifecycle(session, 'attached', { principalId, viewId });
    await audit.tail;
    const files = await fs.readdir(root);
    assert.equal(files.length, 2);
    for (const name of files) {
      const stat = await fs.stat(path.join(root, name));
      assert.ok(stat.size <= 1100);
      if (process.platform !== 'win32') assert.equal(stat.mode & 0o077, 0);
    }
    const first = audit.query({ session: session.id, limit: 1 }, access);
    assert.ok(first.gap && first.status.evicted > 0 && first.more);
    const next = audit.query({ session: session.id, after: first.next }, { views: [], principalId: randomUUID() });
    assert.equal(next.entries[0].sequence, first.next + 1);
    assert.equal(next.entries[0].viewId, null);
    assert.ok(!next.more && !next.gap);
    assert.equal(audit.query(params, access).entries.length, 0);
    console.log('PASS rotation, private segments, quota eviction, explicit gap, cursor paging and hidden views');
  });

  await isolated({}, async audit => {
    for (let i = 0; i < 513; i++) audit.lifecycle(session, 'closing');
    assert.equal(audit.status.pending, 512);
    assert.equal(audit.status.dropped, 1);
    await write('PTY_PROGRESS');
    assert.ok(session.screen().lines[0].includes('PTY_PROGRESS'));
    await audit.tail;
    assert.ok(audit.query({ session: session.id }, access).gap);
  });
  await isolated({}, async (audit, root) => {
    // Removing only this empty test directory forces an actual open failure.
    await fs.rmdir(root);
    try {
      audit.lifecycle(session, 'created');
      await audit.tail;
      assert.equal(audit.status.error, 'AUDIT_WRITE_FAILED');
      assert.equal(audit.status.dropped, 1);
      await write('\r\nSTILL_RUNNING');
      assert.ok(session.screen().lines.includes('STILL_RUNNING'));
    } finally { await fs.mkdir(root, { mode: 0o700 }); }
  });
  console.log('PASS bounded asynchronous queue and visible disk failure without blocking parser progress');

  await isolated({ metadata: false, recording: true }, async audit => {
    const restricted = new TerminalSession({ name: 'secret', program: 'fixture', envRecipient: principalId });
    try {
      audit.watch(restricted);
      audit.lifecycle(restricted, 'created', null, principalId);
      restricted.enqueueOutput(canary);
      await restricted.pending;
      audit.capture(restricted);
      await audit.tail;
      const result = audit.query({ ...params, session: restricted.id }, access);
      assert.deepEqual(result.entries.map(e => e.event), ['lifecycle', 'privacy']);
      assert.equal(result.entries.at(-1).action, 'pause');
      assert.ok(!JSON.stringify(result).includes(canary));
      assert.equal(audit.query({ session: restricted.id }, access).entries.length, 0);
    } finally { restricted.dispose(); }
  });
  console.log('PASS recording independently enabled, environment-secret session never captured');

  await isolated({ recording: true }, async (audit, root) => {
    const target = new TerminalSession({ name: 'private', program: 'fixture', cols: 40, rows: 4 });
    const human = { access: { principalId, role: 'human', permissions: ['private-input'] }, viewer: { viewId } };
    try {
      audit.watch(target);
      audit.lifecycle(target, 'created', null, principalId);
      await target.privacy(human, viewId, true, () => {});
      target.enqueueOutput(canary);
      await target.pending;
      audit.capture(target);
      await assert.rejects(target.privacy(human, viewId, false, () => {}), { code: 'PRIVATE_RESIDUE' });
      target.enqueueOutput('\x1b[3J\x1b[2J\x1b[H');
      await target.pending;
      await target.privacy(human, viewId, false, () => {});
      await audit.tail;
      const page = audit.query({ session: target.id, recording: true }, access);
      const [file] = await fs.readdir(root);
      assert.ok(!(await fs.readFile(path.join(root, file), 'utf8')).includes(canary.slice(0, 16)));
      assert.ok(!JSON.stringify(page).includes(canary.slice(0, 16)));
      const replay = new Replay();
      const frames = page.entries.map(entry => replay.apply(entry));
      assert.deepEqual(frames.filter(e => e.event === 'privacy').map(e => e.paused), [true, false]);
      assert.equal(frames.filter(e => e.screen).length, 2);
      assert.deepEqual(replay.screen.lines, ['', '', '', '']);
      assert.ok(!JSON.stringify(frames).includes(canary.slice(0, 16)));
    } finally { target.dispose(); }
  });
  console.log('PASS manual privacy pause, residue denial, clean full resume and no disclosure in storage, export or replay');

  await isolated({ recording: true }, async (audit, root) => {
    const connection = { access, abort: new AbortController() };
    audit.watch(session);
    audit.lifecycle(session, 'created', null, principalId);
    audit.connected(connection, session);
    const { lease } = session.acquire(canary, principalId);
    const operationId = randomUUID();
    session.pty = { async write(data) { assert.equal(data, canary); } };
    await session.agentInput({ lease, operationId, text: canary }, connection.abort.signal, principalId, () => {});
    session.takeover(principalId, viewId);
    await session.grant(principalId, viewId, () => {});
    connection.abort.abort();
    await write('\r\nsafe output');
    audit.capture(session);
    session.status = 'exited';
    session.exit = { exitCode: 7 };
    audit.lifecycle(session, 'exited');
    await audit.tail;
    const page = audit.query(params, access);
    contract.logs.result.parse(page);
    assert.ok(!page.gap && !page.more);
    const decisions = page.entries.filter(entry => entry.operationId === operationId);
    assert.deepEqual(decisions.map(e => e.outcome), ['queued', 'sent', 'submitted']);
    assert.ok(decisions.every(e => e.principalId === principalId));
    console.log('Synthetic decision', JSON.stringify(decisions.at(-1)));
    assert.deepEqual(page.entries.filter(e => e.event === 'control').map(e => e.owner), ['agent', 'human', 'available']);
    const metadata = audit.query({ session: session.id }, access).entries;
    assert.ok(metadata.every(e => e.event !== 'screen'));
    const [file] = await fs.readdir(root);
    const raw = await fs.readFile(path.join(root, file), 'utf8');
    assert.ok(!raw.includes(canary) && !raw.includes(lease) && !JSON.stringify(page).includes(canary));
    const timeline = raw.trimEnd().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(timeline, page.entries);
    const replay = new Replay();
    const frames = timeline.map(entry => replay.apply(entry));
    assert.ok(frames.every(entry => !entry.gap));
    assert.equal(frames.at(-1).exit.exitCode, 7);
    assert.deepEqual(replay.screen.lines, session.screen().lines);
    assert.deepEqual(replay.screen.grid, session.frame().grid);
    const lastScreen = timeline.filter(e => e.event === 'screen').at(-1);
    assert.equal(lastScreen.screen.incremental, true);
    assert.equal(new Replay().apply(lastScreen).gap, true);
    assert.throws(() => replay.apply(lastScreen), /out-of-order/);
    console.log('PASS exact actors, decisions, ordering, metadata-only reads, input exclusion, offline full+delta replay and gaps');
  });
} finally {
  session.dispose();
}
