import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { BridgeError } from '../src/errors.js';
import { TerminalSession } from '../src/session.js';
import { contract } from '../src/protocol.js';

function gate() {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  return { release, waiting };
}

test('exit before PID acknowledgement still drains the last frame and emits one end', async t => {
  for (const exit of [null, { exitCode: 23 }]) {
    const session = new TerminalSession({ program: 'short-lived' });
    t.after(() => session.dispose());
    let ends = 0;
    session.on('end', () => ends++);
    await session.start({}, (_, data, finish) => {
      data('last frame');
      finish(exit);
      return { started: Promise.resolve(101) };
    });
    const snapshot = await session.snapshot();
    assert.equal(snapshot.status, exit ? 'exited' : 'lost');
    assert.deepEqual(snapshot.exit, exit);
    assert.equal(snapshot.lines[0], 'last frame');
    assert.equal(ends, 1);
  }
});

function fixture(t) {
  const principal = randomUUID(), person = randomUUID(), view = randomUUID();
  const session = new TerminalSession({ program: 'test' });
  const received = [], decisions = [];
  session.on('decision', e => decisions.push(e));
  session.pty = { write: async data => { received.push(data); } };
  t.after(() => session.dispose());
  const { lease, control } = session.acquire('agent', principal);
  const action = { session: session.id, lease, generation: control.generation, text: 'synthetic-input' };
  const agent = (data, signal, validate = () => {}) =>
    session.agentInput({ ...action, ...data }, signal, principal, validate);
  const human = (data, id = view) => session.humanInput(data, person, id, undefined, () => {});
  return { session, principal, person, view, received, decisions, action, agent, human };
}

test('principal, generation, renewal, expiry, invalidation and session isolation', t => {
  const { session, principal, action } = fixture(t);
  const other = fixture(t);
  const previous = session.info().control;
  assert.throws(() => session.acquire('agent', principal, 1000), { code: 'AGENT_CONTROL' });
  assert.throws(() => session.acquire('different', principal), { code: 'AGENT_CONTROL' });
  assert.deepEqual(session.info().control, previous);
  assert.throws(() => session.acquire('agent', randomUUID()), { code: 'AGENT_CONTROL' });
  assert.throws(() => session.renew(action, randomUUID()), { code: 'AGENT_CONTROL' });
  assert.throws(() => session.renew({ ...action, generation: 0 }, principal), { code: 'LEASE_REVOKED' });
  assert.equal(session.renew({ ...action, ttlMs: 1000 }, principal).generation, action.generation);
  session.deadline = 0;
  assert.throws(() => session.checkLease(action.lease, principal), { code: 'LEASE_REVOKED' });
  const next = session.acquire('agent', principal);
  assert.notEqual(next.lease, action.lease);
  session.revoke(principal, 'ROTATED');
  assert.equal(session.control.owner, 'available');
  assert.equal(other.session.control.owner, 'agent');
  assert.ok(!contract.renew.params.safeParse({ session: session.id, lease: action.lease }).success);
});

test('one grant can serve independent conversations without sharing leases or receipts', async t => {
  const { session, principal, action, agent, received, decisions } = fixture(t);
  const first = randomUUID(), second = randomUUID(), operationId = randomUUID();
  const held = conversationId => session.acquire('agent', principal, undefined, conversationId);
  session.release(action.lease, principal);
  const { lease, control } = held(first);
  session.observed(principal, (await session.snapshot()).control, first);
  const request = { lease, generation: control.generation, conversationId: first, operationId, text: 'one' };
  for (const conversationId of [undefined, first, second]) {
    assert.throws(() => held(conversationId), { code: 'AGENT_CONTROL' });
  }
  assert.equal(session.renew(request, principal).generation, request.generation);
  const receipt = await agent(request);
  assert.deepEqual(await agent(request), receipt);
  for (const conversationId of [undefined, second]) {
    const other = { ...request, conversationId };
    assert.equal(session.input.status(principal, operationId, conversationId).state, 'unknown');
    assert.throws(() => session.renew(other, principal), { code: 'AGENT_CONTROL' });
    assert.throws(() => session.release(lease, principal, conversationId), { code: 'AGENT_CONTROL' });
    // Even an identical retry cannot read another conversation's cached submission.
    await assert.rejects(agent(other), { code: 'AGENT_CONTROL' });
    assert.equal(session.input.status(principal, operationId, conversationId).state, 'rejected');
  }
  assert.deepEqual(received, ['one']);
  assert.equal(session.input.status(principal, operationId, first).state, 'submitted');
  session.release(lease, principal, first);
  const next = held(second);
  assert.notEqual(next.lease, lease);
  const otherId = randomUUID();
  const inherited = { lease: next.lease, generation: next.control.generation, conversationId: second, text: 'blind' };
  await assert.rejects(agent(inherited), { code: 'SCREEN_REQUIRED' });
  session.observed(principal, next.control, first);
  await assert.rejects(agent(inherited), { code: 'SCREEN_REQUIRED' });
  session.observed(principal, (await session.snapshot()).control, second);
  await agent({ lease: next.lease, generation: next.control.generation, conversationId: second, operationId: otherId, text: 'two' });
  assert.equal(session.input.status(principal, otherId, first).state, 'unknown');
  assert.deepEqual(await agent(request), receipt);
  assert.deepEqual(received, ['one', 'two']);
  const published = JSON.stringify([decisions, session.info(), receipt]);
  for (const value of [first, second, lease, next.lease]) assert.ok(!published.includes(value));
});

test('release, expiry and revocation cannot pass unfinished input to a blind writer', async t => {
  for (const reason of ['release', 'expire', 'revoke']) {
    const { session, principal, action, agent, received } = fixture(t);
    await agent({ text: 'unfinished' });
    if (reason === 'release') session.release(action.lease, principal);
    if (reason === 'expire') { session.deadline = 0; session.expire(); }
    if (reason === 'revoke') session.revoke(principal, 'ROTATED');
    const next = session.acquire('agent', principal);
    const request = { lease: next.lease, generation: next.control.generation, keys: ['enter'], text: undefined };
    await assert.rejects(agent(request), { code: 'SCREEN_REQUIRED' });
    assert.deepEqual(received, ['unfinished']);
    session.observed(principal, (await session.snapshot()).control);
    await agent({ ...request, keys: ['left'] });
    assert.deepEqual(received, ['unfinished', '\x1b[D']);
  }
});

test('stalled output releases its writer on takeover, cancellation or expiry', async t => {
  for (const change of ['takeover', 'disconnect', 'expire']) {
    const { session, agent, human, received, principal } = fixture(t);
    const blocked = gate();
    session.pending = blocked.waiting;
    const cancel = new AbortController();
    const operationId = randomUUID();
    const result = agent({ operationId }, cancel.signal);
    await Promise.resolve();
    assert.equal(session.input.status(principal, operationId).state, 'queued');
    if (change === 'takeover') await human('h');
    else if (change === 'disconnect') cancel.abort();
    else { session.deadline = 0; session.expire(); }
    await assert.rejects(result, { code: change === 'disconnect' ? 'DISCONNECTED' : 'LEASE_REVOKED' });
    blocked.release();
    assert.deepEqual(received, change === 'takeover' ? ['h'] : []);
    assert.equal(session.input.status(principal, operationId).state, change === 'disconnect' ? 'cancelled' : 'rejected');
  }
});

test('a read ahead of a previous backend acknowledgement cannot authorize another writer', async t => {
  const { session, agent, principal, action, received } = fixture(t);
  const started = gate(), ack = gate();
  session.pty.write = async data => { started.release(); await ack.waiting; received.push(data); };
  const late = agent({ text: 'part' });
  await started.waiting;
  session.release(action.lease, principal);
  const { lease, control } = session.acquire('other', principal);
  const next = { lease, generation: control.generation, text: 'next' };
  session.observed(principal, (await session.snapshot()).control);
  ack.release();
  await late;
  await assert.rejects(agent(next), { code: 'SCREEN_REQUIRED' });
  assert.deepEqual(received, ['part']);
});

test('check current authorization and screen immediately before submission', async t => {
  const { session, agent, received } = fixture(t);
  const blocked = gate();
  session.pending = blocked.waiting;
  let valid = true;
  const revoked = agent({}, undefined, () => { if (!valid) throw new BridgeError('FORBIDDEN', 'Denied.'); });
  const stale = agent({ expectRevision: 0 });
  await Promise.resolve();
  valid = false;
  session.revision++;
  blocked.release();
  await assert.rejects(revoked, { code: 'FORBIDDEN' });
  await assert.rejects(stale, { code: 'SCREEN_CHANGED' });
  assert.deepEqual(received, []);
});

test('queued writes cannot overtake backend acknowledgement, old bytes are not replayed', async t => {
  const { session, agent, human, principal, received, decisions, action } = fixture(t);
  const ack = gate(), sent = gate();
  session.pty.write = async data => { received.push(data); sent.release(); await ack.waiting; };
  const operationId = randomUUID();
  const request = { operationId };
  const cancel = new AbortController();
  const original = agent(request, cancel.signal);
  const retry = agent(request);
  await sent.waiting;
  const queued = agent({ text: 'must-not-reach-pty' });
  const humanWrite = human('human');
  cancel.abort();
  assert.deepEqual(received, [action.text]);
  assert.equal(session.input.status(principal, operationId).state, 'sent');
  assert.equal(session.input.status(randomUUID(), operationId).state, 'unknown');
  ack.release();
  assert.deepEqual(await original, await retry);
  await assert.rejects(queued, { code: 'LEASE_REVOKED' });
  await humanWrite;
  assert.deepEqual(await agent(request), await original);
  await assert.rejects(agent({ operationId, text: 'changed' }), { code: 'OPERATION_CONFLICT' });
  assert.deepEqual(received, [action.text, 'human']);
  const status = session.input.status(principal, operationId);
  assert.ok(contract['operation-status'].result.safeParse(status).success);
  assert.equal(status.state, 'submitted');
  assert.equal(status.generation, action.generation);
  assert.deepEqual(decisions.filter(e => e.operationId === operationId).map(e => e.outcome),
    ['queued', 'duplicate', 'sent', 'submitted', 'duplicate', 'rejected']);
  for (const value of [action.text, action.lease, 'must-not-reach-pty']) assert.ok(!JSON.stringify(decisions).includes(value));
  session.input.records.get(principal + '/' + operationId).expires = 0;
  assert.equal(session.input.status(principal, operationId).state, 'unknown');
});

test('uncertain backend receipt stays unknown on retry', async t => {
  const { session, principal, agent, received } = fixture(t);
  session.pty.write = async data => { received.push(data); throw Error('ack unavailable'); };
  const operationId = randomUUID();
  await assert.rejects(agent({ operationId }), { code: 'STATE_UNKNOWN' });
  await assert.rejects(agent({ operationId }), { code: 'STATE_UNKNOWN' });
  assert.equal(session.input.status(principal, operationId).state, 'unknown');
  assert.equal(received.length, 1);
});

test('human view exclusion, disconnect recovery and partial-line handoff require a fresh read', async t => {
  const { session, principal, person, view, human, agent, received } = fixture(t);
  const second = randomUUID();
  await human('partial');
  assert.throws(() => human('another', second), { code: 'HUMAN_CONTROL' });
  session.emit('state', 'detached', { viewId: view });
  assert.ok(session.control.disconnected);
  assert.throws(() => session.acquire('agent', principal), { code: 'HUMAN_CONTROL' });
  session.takeover(person, second);
  const typed = human(' line', second);
  const grant = session.grant(person, second, () => {});
  await Promise.all([typed, grant]);
  const { lease, control } = session.acquire('agent', principal);
  const input = { lease, generation: control.generation, text: '!' };
  session.observed(person, control);
  await assert.rejects(agent(input), { code: 'SCREEN_REQUIRED' });
  assert.deepEqual(received, ['partial', ' line']);
  session.observed(principal, (await session.snapshot()).control);
  await agent(input);
  assert.deepEqual(received, ['partial', ' line', '!']);
});

test('post-submit observation leaves the queue free and cannot write again', async t => {
  const { session, agent, human, received } = fixture(t);
  const submitted = once(session, 'decision');
  const waiting = agent({ text: 'x', observe: { text: 'done' } });
  await submitted;
  await session.input.tail;
  await human('y');
  session.enqueueOutput('done');
  assert.equal((await waiting).reason, 'matched');
  assert.deepEqual(received, ['x', 'y']);
});

test('received output still in the parser cannot become a post-input match', async t => {
  for (const mode of ['inline', 'separate', 'fresh']) {
    const { session, agent, principal, received } = fixture(t);
    const observe = { text: 'MARKER', timeoutMs: 80 };
    const operationId = randomUUID();
    const request = { operationId, observe: mode === 'separate' ? undefined : observe };
    const blocked = gate();
    session.pending = blocked.waiting;
    session.enqueueOutput('first\r\n');
    session.pty.write = async data => {
      received.push(data);
      if (mode === 'fresh') session.enqueueOutput('MARKER');
    };
    const result = agent(request);
    await Promise.resolve(); // writer is waiting on the first output chunk
    session.enqueueOutput(mode === 'fresh' ? 'earlier\r\n' : 'MARKER');
    blocked.release();
    const receipt = await result;
    const observation = mode === 'separate'
      ? await session.waitFor({ ...observe, afterRevision: receipt.revision }) : receipt;
    assert.equal(observation.reason, mode === 'fresh' ? 'matched' : 'timeout');
    assert.equal(receipt.revision, 2);
    assert.equal(session.input.status(principal, operationId).revision, receipt.revision);
    assert.equal((await agent(request)).revision, receipt.revision);
    assert.equal(received.length, 1);
  }
});

test('a failed resize cannot hide a pending prompt from a guarded input', async t => {
  const { session, agent, received } = fixture(t);
  const resizing = gate();
  session.pty.resize = async () => { await resizing.waiting; throw Error('resize failed'); };
  const resize = assert.rejects(session.resize(32, 10), /resize failed/);
  const write = agent({ expectRevision: 0 });
  await Promise.resolve();
  session.enqueueOutput('new prompt');
  resizing.release();
  await resize;
  await assert.rejects(write, { code: 'SCREEN_CHANGED' });
  assert.deepEqual(received, []);
  await session.pending;
});

test('text observation ignores old matches, including unrelated output and scroll', async t => {
  const { session, agent } = fixture(t);
  const print = async data => { session.enqueueOutput(data); await session.pending; };
  await print('\r\nDONE');
  const base = await session.snapshot();
  session.pty.write = () => print('\r\nunrelated');
  const observe = { text: 'DONE', timeoutMs: 40 };
  const stale = await agent({ observe });
  assert.equal(stale.reason, 'timeout');
  assert.equal((await session.waitFor({ ...observe, afterRevision: base.revision })).reason, 'timeout');
  assert.equal((await session.waitFor(observe)).reason, 'matched');
  session.pty.write = () => print('\r\nDONE');
  const retry = { observe, operationId: randomUUID() };
  assert.equal((await agent(retry)).reason, 'matched');
  assert.equal((await agent(retry)).reason, 'matched');
  assert.equal((await session.waitFor({ ...observe, afterRevision: base.revision })).reason, 'matched');
  const previous = await session.snapshot();
  await print('\r\n'.repeat(27));
  assert.equal((await session.waitFor({ ...observe, afterRevision: previous.revision })).reason, 'timeout');
});

test('a marker that disappears and returns is fresh; an evicted base cannot prove a match', async t => {
  const { session } = fixture(t);
  session.enqueueOutput('READY');
  const { revision } = await session.snapshot();
  const waiting = session.waitFor({ text: 'READY', afterRevision: revision, timeoutMs: 1000 });
  session.enqueueOutput('\r\x1b[2Kbusy');
  await session.pending;
  session.enqueueOutput('\r\x1b[2KREADY');
  assert.equal((await waiting).matched, true);
  session.display.clear();
  assert.equal((await session.waitFor({ text: 'READY', afterRevision: revision, timeoutMs: 40 })).reason, 'timeout');
});

test('afterEcho ignores echoed command even across wraps and viewport scroll-off, and fingerprint covers new observe fields', async t => {
  const principal = randomUUID();
  const session = new TerminalSession({ program: 'echo-test', cols: 20, rows: 4 });
  t.after(() => session.dispose());
  session.pty = { write: async () => {} };
  const { lease, control } = session.acquire('agent', principal);
  const send = data => session.agentInput(
    { session: session.id, lease, generation: control.generation, ...data }, undefined, principal, () => {});
  const print = async data => { session.enqueueOutput(data); await session.pending; };

  // Seed an older occurrence that will scroll off the 4-row viewport during echo.
  await print('MY_MARK_1234567890\r\nline1\r\nline2\r\n$ ');
  const echoOnly = gate();
  session.pty.write = async () => {
    await print('echo MY_MARK_1234567890\r\n');
    echoOnly.release();
  };
  const op1 = randomUUID();
  const pending = send({
    operationId: op1, line: 'echo MY_MARK_1234567890',
    observe: { text: 'MY_MARK_1234567890', afterEcho: true, timeoutMs: 2000 },
  });
  await echoOnly.waiting;
  let settled = false;
  pending.then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(settled, false, 'afterEcho must not match on command echo alone');
  // Print extra lines so the echoed line itself scrolls off the 4-row viewport before output.
  await print('noise1\r\nnoise2\r\nnoise3\r\nMY_MARK_1234567890\r\n$ ');
  const matched = await pending;
  assert.equal(matched.reason, 'matched');

  // Fingerprint must reject same operationId with different afterEcho or settleQuietMs.
  await assert.rejects(send({
    operationId: op1, line: 'echo MY_MARK_1234567890',
    observe: { text: 'MY_MARK_1234567890', afterEcho: false, timeoutMs: 2000 },
  }), { code: 'OPERATION_CONFLICT' });
  await assert.rejects(send({
    operationId: op1, line: 'echo MY_MARK_1234567890',
    observe: { text: 'MY_MARK_1234567890', afterEcho: true, settleQuietMs: 150, timeoutMs: 2000 },
  }), { code: 'OPERATION_CONFLICT' });
  // Identical retry succeeds.
  assert.equal((await send({
    operationId: op1, line: 'echo MY_MARK_1234567890',
    observe: { text: 'MY_MARK_1234567890', afterEcho: true, timeoutMs: 2000 },
  })).reason, 'matched');

  // When echoHits === 0 (e.g. printf split), afterEcho behaves like a standard match.
  session.pty.write = async () => { await print("printf '%s%s' SPLIT_ MARK\r\nSPLIT_MARK\r\n$ "); };
  const splitRes = await send({
    line: "printf '%s%s' SPLIT_ MARK",
    observe: { text: 'SPLIT_MARK', afterEcho: true, timeoutMs: 1000 },
  });
  assert.equal(splitRes.reason, 'matched');
});

test('settleQuietMs waits for prompt settle and never downgrades a match to timeout', async t => {
  const { session, agent } = fixture(t);
  const print = async data => { session.enqueueOutput(data); await session.pending; };
  await print('$ ');
  session.pty.write = async () => {
    await print('echo SETTLE_OK\r\n');
    setTimeout(() => session.enqueueOutput('SETTLE_OK\r\n'), 20);
    setTimeout(() => session.enqueueOutput('PROMPT_READY$ '), 70);
  };
  const settled = await agent({
    text: undefined, line: 'echo SETTLE_OK',
    observe: { text: 'SETTLE_OK', afterEcho: true, settleQuietMs: 150, timeoutMs: 3000 },
  });
  assert.equal(settled.reason, 'matched');
  assert.ok(settled.snapshot.lines.join('\n').includes('PROMPT_READY$ '));

  // Continuous output after match exceeds overall timeoutMs -> must still return 'matched'.
  let noise;
  session.pty.write = async () => {
    await print('BOUND_OK\r\n');
    noise = setInterval(() => session.enqueueOutput('.'), 40);
  };
  try {
    const bounded = await agent({
      text: undefined, line: 'run',
      observe: { text: 'BOUND_OK', settleQuietMs: 300, timeoutMs: 220 },
    });
    assert.equal(bounded.reason, 'matched');
    assert.ok(bounded.snapshot.lines.join('\n').includes('BOUND_OK'));
  } finally {
    clearInterval(noise);
  }
});

test('afterEcho anchors dispose markers on match, failed submit, expiry sweep and session exit', async t => {
  const principal = randomUUID();
  const session = new TerminalSession({ program: 'marker-lifecycle', cols: 40, rows: 6 });
  t.after(() => session.dispose());
  let finishPty;
  let writeHandler = async () => {};
  await session.start({}, (_, _data, finish) => {
    finishPty = finish;
    return {
      started: Promise.resolve(4242),
      write: data => writeHandler(data),
    };
  });
  const markers = [];
  const origCreateAnchor = session.display.createAnchor.bind(session.display);
  session.display.createAnchor = text => {
    const anchor = origCreateAnchor(text);
    if (anchor?.marker) markers.push(anchor.marker);
    return anchor;
  };
  const { lease, control } = session.acquire('agent', principal);
  const send = data => session.agentInput(
    { session: session.id, lease, generation: control.generation, ...data }, undefined, principal, () => {});
  const print = async data => { session.enqueueOutput(data); await session.pending; };
  await print('$ ');

  // 1. Completed operationId match disposes marker immediately while keeping retry working.
  const opMatch = randomUUID();
  writeHandler = async () => { await print('echo MATCH_DISPOSE\r\nMATCH_DISPOSE\r\n$ '); };
  const matched = await send({
    operationId: opMatch, line: 'echo MATCH_DISPOSE',
    observe: { text: 'MATCH_DISPOSE', afterEcho: true, timeoutMs: 1000 },
  });
  assert.equal(matched.reason, 'matched');
  assert.equal(markers.length, 1);
  assert.equal(markers[0].isDisposed, true, 'marker must be disposed on completed operationId match');
  const retry = await send({
    operationId: opMatch, line: 'echo MATCH_DISPOSE',
    observe: { text: 'MATCH_DISPOSE', afterEcho: true, timeoutMs: 1000 },
  });
  assert.equal(retry.reason, 'matched');
  assert.equal(markers.length, 1, 'duplicate retry must not allocate a new marker');

  // 2. Failed submit disposes marker immediately (both with and without operationId).
  writeHandler = async () => { throw new Error('write-boom'); };
  await assert.rejects(send({
    line: 'echo FAIL_NO_OP',
    observe: { text: 'FAIL_NO_OP', afterEcho: true, timeoutMs: 1000 },
  }), { code: 'STATE_UNKNOWN' });
  assert.equal(markers.length, 2);
  assert.equal(markers[1].isDisposed, true, 'marker must be disposed on failed submit without operationId');
  const opFail = randomUUID();
  await assert.rejects(send({
    operationId: opFail, line: 'echo FAIL_WITH_OP',
    observe: { text: 'FAIL_WITH_OP', afterEcho: true, timeoutMs: 1000 },
  }), { code: 'STATE_UNKNOWN' });
  assert.equal(markers.length, 3);
  assert.equal(markers[2].isDisposed, true, 'marker must be disposed on failed submit with operationId');

  // 3. Timed-out operationId retains marker until retention expires, then sweep disposes it.
  const opTimeout = randomUUID();
  writeHandler = async () => { await print('echo TIMEOUT_SWEEP\r\n'); };
  const timedOut = await send({
    operationId: opTimeout, line: 'echo TIMEOUT_SWEEP',
    observe: { text: 'TIMEOUT_SWEEP', afterEcho: true, timeoutMs: 50 },
  });
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(markers.length, 4);
  assert.equal(markers[3].isDisposed, false, 'marker stays live for retry within retention');
  for (const record of session.input.records.values()) {
    if (record.status.operationId === opTimeout) record.expires = performance.now() - 1;
  }
  writeHandler = async () => { await print('ok\r\n'); };
  await send({ line: 'trigger-sweep' });
  assert.equal(markers[3].isDisposed, true, 'expired marker must be disposed on subsequent submit sweep');

  // 4. Session exit disposes all remaining live markers while keeping operation-status readable.
  const opExit = randomUUID();
  writeHandler = async () => { await print('echo EXIT_DISPOSE\r\n'); };
  const pendingExit = await send({
    operationId: opExit, line: 'echo EXIT_DISPOSE',
    observe: { text: 'EXIT_DISPOSE', afterEcho: true, timeoutMs: 50 },
  });
  assert.equal(pendingExit.reason, 'timeout');
  assert.equal(markers.length, 5);
  assert.equal(markers[4].isDisposed, false);
  const ended = once(session, 'end');
  finishPty({ exitCode: 0 });
  await ended;
  assert.equal(markers[4].isDisposed, true, 'session exit must dispose remaining live markers');
  assert.equal(session.input.status(principal, opExit).state, 'submitted');
});
