import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { childEnvironment, registerSecret, revokeRecipient, revokeSecret, secretStatus, userEnvironment } from '../src/secrets.js';
import { TerminalSession } from '../src/session.js';
import { attachViewer, detachViewer, endViews } from '../src/views.js';
import { contract } from '../src/protocol.js';

const value = () => randomBytes(20).toString('hex');
const invalid = { code: 'INVALID_SECRET_REF' };
const restricted = { code: 'PRIVATE_SESSION' };

test('a delegated registration binds purpose, principal, variable and optional creation UUID', () => {
  const issuer = randomUUID(), recipient = randomUUID(), operationId = randomUUID();
  const secret = value();
  assert.throws(() => registerSecret({ value: secret }, recipient, issuer), { code: 'INVALID_SECRET_SCOPE' });
  assert.ok(!contract.secret.params.safeParse({ value: secret, purpose: 'input' }).success);
  assert.ok(!contract.secret.params.safeParse({ value: secret, ttlMs: 300001 }).success);
  const { ref } = registerSecret({ value: secret, name: 'SAMPLE', operationId }, recipient, issuer);
  const request = { envRefs: { SAMPLE: ref }, operationId };
  assert.throws(() => childEnvironment(request, issuer), invalid);
  assert.throws(() => childEnvironment({ ...request, operationId: randomUUID() }, recipient), invalid);
  assert.throws(() => childEnvironment({ envRefs: { OTHER: ref }, operationId }, recipient), invalid);
  assert.equal(secretStatus(ref, issuer, false).state, 'unknown');
  assert.equal(secretStatus(ref, issuer, true).state, 'available');
  assert.ok(childEnvironment(request, recipient).SAMPLE === secret);
  assert.equal(secretStatus(ref, recipient, false).state, 'consumed');
  assert.throws(() => childEnvironment(request, recipient), invalid);
  assert.ok(!JSON.stringify(secretStatus(ref, recipient, false)).includes(ref));
});

test('wall clock changes do not consume a valid reference', t => {
  const id = randomUUID();
  const { ref, expiresAt } = registerSecret({ value: value() }, id, id);
  const future = Date.now() + 360000;
  t.mock.method(Date, 'now', () => future);
  assert.deepEqual(secretStatus(ref, id), { state: 'available', expiresAt });
  revokeSecret(ref);
});

test('atomic resolve, reserved names, single use, revocation and actual expiry', async () => {
  const id = randomUUID();
  const make = options => registerSecret({ value: value(), ...options }, id, id);
  const { ref } = make();
  const apply = envRefs => childEnvironment({ envRefs }, id);
  assert.throws(() => apply({ ONE: ref, TWO: randomUUID() }), invalid);
  assert.throws(() => apply({ ONE: ref, TWO: ref }), invalid);
  assert.throws(() => apply({ VTB_CREDENTIAL_FILE: ref }), { code: 'INVALID_ENV' });
  assert.equal(secretStatus(ref, id).state, 'available');
  revokeSecret(ref);
  assert.equal(secretStatus(ref, id).state, 'revoked');
  assert.throws(() => apply({ ONE: ref }), invalid);
  const rotated = make();
  revokeRecipient(id);
  assert.throws(() => apply({ ONE: rotated.ref }), invalid);
  const expired = make({ ttlMs: 1000 });
  await delay(Math.max(0, Date.parse(expired.expiresAt) - Date.now() + 1));
  assert.equal(secretStatus(expired.ref, id).state, 'expired');
  assert.throws(() => apply({ ONE: expired.ref }), invalid);
});

test('login environment and explicit non-secret variables survive, unrelated broker variables do not', () => {
  const sentinel = value();
  const env = userEnvironment({ PATH: 'bin', HOME: 'home', SHELL: 'shell', VTB_RUNTIME_DIR: 'isolated',
    VTB_INHERIT_ENV: 'CUSTOM,VTB_CREDENTIAL_FILE', CUSTOM: 'allowed', VTB_CREDENTIAL_FILE: sentinel,
    VTB_BROKER_INSTANCE_ID: sentinel, VTB_TOKEN: sentinel, LC_SECRET: sentinel, SDK_API_KEY: sentinel,
    VTB_SSH_HOST: sentinel, VTB_SSH_CONFIG: sentinel, VTB_SSH_RUNTIME_ID: sentinel, VTB_AUDIT: sentinel, VTB_RECORDING: sentinel,
    WSLENV: 'CUSTOM/u:SDK_API_KEY/u:VTB_CREDENTIAL_FILE/u' });
  assert.deepEqual(env, { PATH: 'bin', HOME: 'home', SHELL: 'shell', VTB_RUNTIME_DIR: 'isolated',
    CUSTOM: 'allowed', WSLENV: 'CUSTOM/u' });
  const forwarded = childEnvironment({}, randomUUID());
  assert.equal(forwarded.CODEX_PERMISSION_PROFILE, process.env.CODEX_PERMISSION_PROFILE);
  assert.ok(Object.keys(forwarded).some(key => key.toUpperCase() === 'PATH'));
});

function terminal(t, envRecipient) {
  const session = new TerminalSession({ program: 'test', envRecipient, cols: 52, rows: 3 });
  session.pty = { write: async () => {} };
  t.after(() => {
    endViews(session, { forget: true });
    session.dispose();
  });
  return session;
}

function context(role = 'human', principalId = randomUUID()) {
  const frames = [];
  return {
    access: { principalId, role, permissions: role === 'observer' ? ['read', 'attach'] :
      ['read', 'attach', 'human-input', 'private-input'] },
    frames, limits: { activeViews: 12, retainedViews: 12 },
    notify: (_view, event, payload) => { if (event === 'frame') frames.push(payload.frame); },
  };
}

const attach = (session, user) => attachViewer(user, session, { cols: 52, rows: 3 });

test('private exit and later keystrokes cannot overtake each other during screen drain', async t => {
  const session = terminal(t), user = context();
  const { viewId } = await attach(session, user);
  const validate = () => {};
  await session.privacy(user, viewId, true, validate);
  session.enqueueOutput('\x1b[2J\x1b[3J');
  await session.pending;
  let resume;
  session.pending = new Promise(resolve => { resume = resolve; });
  let writes = 0;
  session.pty.write = async () => { writes++; };
  const end = session.privacy(user, viewId, false, validate);
  await Promise.resolve();
  const input = session.humanInput('private', user.access.principalId, viewId, undefined, validate, true);
  const results = Promise.allSettled([end, input]);
  await new Promise(resolve => setImmediate(resolve));
  resume();
  const [transition, late] = await results;
  assert.equal(writes, 0);
  assert.equal(transition.status, 'fulfilled');
  assert.equal(late.reason?.code, 'HUMAN_CONTROL');
  assert.equal(session.isPrivate(), false);
});

test('environment sessions never disclose to recorders or unrelated observers', async t => {
  const recipient = randomUUID(), observer = context('observer'), owner = context('observer', recipient);
  const session = terminal(t, recipient);
  assert.ok(session.info().private);
  assert.ok(!session.canDisclose());
  assert.ok(!session.canDisclose(observer));
  assert.ok(session.canDisclose(owner));
  assert.ok(session.canDisclose(context('control')));
  await assert.rejects(attach(session, observer), restricted);
  const marker = value();
  session.enqueueOutput(marker);
  const read = user => session.disclose(user, () => session.snapshot({ history: 3 }));
  await assert.rejects(read(observer), restricted);
  assert.ok((await read(owner)).lines.join('').includes(marker));
});

test('private manual input suppresses live viewers, in-flight reads, wait, history and cached deltas', async t => {
  const session = terminal(t);
  const human = context(), observer = context('observer');
  const { viewId } = await attach(session, human);
  await attach(session, observer);
  const principal = human.access.principalId;
  const privateMode = active => session.privacy(human, viewId, active, () => {});
  const evidence = [];
  session.on('decision', event => evidence.push(event));
  session.on('privacy', event => evidence.push(event));
  session.enqueueOutput('PASSWORD');
  const before = await session.snapshot();
  const waiting = assert.rejects(session.disclose(observer, () =>
    session.waitFor({ text: 'never', timeoutMs: 5000 })), restricted);
  await Promise.resolve();
  const stale = assert.rejects(session.disclose(observer, () => session.snapshot()), restricted);
  assert.ok((await privateMode(true)).private);
  await Promise.all([waiting, stale]);
  assert.ok(!session.canDisclose());
  assert.throws(() => session.grant(principal, viewId, () => {}), restricted);
  assert.throws(() => session.humanInput('x', principal, viewId, undefined, () => {}), restricted);
  const marker = value();
  await session.humanInput(marker, principal, viewId, undefined, () => {}, true);
  session.enqueueOutput(marker + '\r\n'.repeat(6));
  await session.pending;
  session.emit('frame', session.frame());
  assert.ok(human.frames.length);
  assert.ok(!observer.frames.length);
  await assert.rejects(session.disclose(observer, () => session.snapshot({ history: 1000 })), restricted);
  await assert.rejects(attach(session, context('observer')), restricted);
  await assert.rejects(privateMode(false), { code: 'PRIVATE_RESIDUE' });
  assert.ok(session.isPrivate());
  session.enqueueOutput('\x1b[3J\x1b[2J\x1b[H');
  await session.pending;
  assert.ok(!(await privateMode(false)).private);
  assert.ok(session.canDisclose());
  assert.throws(() => session.humanInput('x', principal, viewId, undefined, () => {}, true), restricted);
  const after = await session.snapshot({ since: before.revision });
  assert.equal(after.incremental, false);
  evidence.push(observer.frames, after, await session.snapshot({ history: 1000 }));
  assert.ok(!JSON.stringify(evidence).includes(marker));
});

test('a disconnected private owner can recover, another human cannot claim or observe its view', async t => {
  const session = terminal(t);
  const human = context(), watcher = context();
  const { viewId } = await attach(session, human);
  const other = await attach(session, watcher);
  await session.privacy(human, viewId, true, () => {});
  session.enqueueOutput('private');
  await session.pending;
  detachViewer(human);
  assert.ok(session.control.disconnected && session.isPrivate());
  assert.throws(() => session.takeover(watcher.access.principalId, other.viewId), restricted);
  await assert.rejects(attach(session, context()), restricted);
  const next = context('human', human.access.principalId);
  const recovered = await attach(session, next);
  assert.equal(recovered.frame.control.viewId, recovered.viewId);
  assert.ok(session.canDisclose(next, recovered.viewId));
  assert.ok(!session.canDisclose(next));
  assert.ok(!session.canDisclose(watcher, other.viewId));
  assert.equal(session.control.owner, 'human');
});
