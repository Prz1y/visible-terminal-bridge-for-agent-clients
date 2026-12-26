import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { contract, viewAttachTimeoutMs, viewRequestTimeoutMs } from '../src/protocol.js';
import { cliPath, cwd, exec, isolated } from './wire.js';

const loader = new URL('./mock-view-loader.mjs', import.meta.url).href;
const fixture = { program: process.execPath, args: ['test/tui-fixture.js'] };
const fastScript = code => ({
  program: process.execPath,
  args: ['-e', "console.log('FINAL_OUTPUT'); process.exitCode = " + code, 'VTB_WAIT_VIEW_EXIT'],
});

assert.ok(viewRequestTimeoutMs('open', {}) > viewAttachTimeoutMs);
assert.ok(viewRequestTimeoutMs('create', { attach: true }) > viewRequestTimeoutMs('open', {}));
for (const method of ['open', 'create']) {
  assert.ok(viewRequestTimeoutMs(method, { attach: true }, true) > viewRequestTimeoutMs(method, { attach: true }));
}
assert.equal(viewRequestTimeoutMs('create', {}), undefined);
for (const params of [{ attachOptions: {} }, { attach: false, attachOptions: {} },
  { attach: true, attachOptions: { extra: true } }, { holdOnExit: 'bad' }]) {
  assert.equal(contract.create.params.safeParse(params).success, false);
}

await isolated(async ({ peer, hello, file, env, cli }) => {
  async function operator(role = 'control') {
    const client = await peer();
    await client.call('hello', { ...hello, role });
    return client;
  }
  const admin = await operator(), inspect = await operator();
  const list = () => inspect.call('list');
  const byName = async name => (await list()).find(session => session.name === name);
  async function until(check) {
    for (let i = 0; i < 300; i++) {
      const result = await check();
      if (result) return result;
      await delay(25);
    }
    assert.fail('Fixture predicate timed out');
  }
  const getView = async (session, viewId) => (await list()).find(item => item.id === session).views.find(view => view.viewId === viewId);
  async function grant(permissions, sessions = '*', views = '*', role = 'agent') {
    const access = await admin.call('grant', { displayName: 'view fixture', role, permissions, sessions, views });
    const cred = JSON.parse(await fs.readFile(file('client-' + access.principalId + '.json'), 'utf8'));
    return { access, cred };
  }
  async function login(credential) {
    const client = await peer();
    await client.call('hello', { ...hello, ...credential });
    return client;
  }
  async function close(session) {
    await admin.call('close', { session });
    await admin.call('forget', { session });
  }

  const missingOpen = await grant(['create', 'secret-use', 'read']);
  const noOpen = await login(missingOpen.cred);
  const { ref } = await admin.call('secret', { value: 'synthetic-no-open', principalId: missingOpen.access.principalId,
    name: 'VIEW_FIXTURE', purpose: 'create-env' });
  await noOpen.denied('FORBIDDEN', 'create', { ...fixture, attach: true, envRefs: { VIEW_FIXTURE: ref } });
  assert.equal((await list()).length, 0);
  assert.equal((await admin.call('secret-status', { ref })).state, 'available');
  await admin.call('revoke-secret', { ref });
  const observer = await operator('observer');
  await observer.denied('FORBIDDEN', 'create', { ...fixture, attach: true });
  for (const params of [{ attachOptions: {} }, { attach: false, attachOptions: {} }]) {
    await admin.denied('INVALID_PARAMS', 'create', { ...fixture, ...params });
  }
  console.log('PASS create preflight rejects unauthorized attach and invalid options before consuming refs or starting a PTY');

  const request = { ...fixture, name: 'failed-attach', attach: true, operationId: randomUUID(),
    attachOptions: { requestId: 'fail-resolved' } };
  const failed = await admin.call('create', request);
  assert.equal(failed.status, 'running');
  assert.equal(failed.attachError.code, 'LAUNCH_FAILED');
  assert.equal((await admin.call('create', request)).attachError.code, 'LAUNCH_FAILED');
  assert.equal((await byName(request.name)).views.length, 1);
  const recovered = await admin.call('open', { session: failed.id });
  assert.equal(recovered.state, 'attached');
  assert.equal(recovered.sessionId, failed.id);
  assert.equal((await byName(request.name)).control.owner, 'available');
  await admin.call('close-view', { viewId: recovered.viewId });
  assert.equal((await admin.call('create', request)).attachError.code, 'LAUNCH_FAILED');
  await close(failed.id);

  const op = { ...fixture, name: 'create-once', attach: true, holdOnExit: 'always', operationId: randomUUID() };
  const [first, duplicate] = await Promise.all([admin.call('create', op),
    inspect.call('create', { ...op, attachOptions: { readOnly: false } })]);
  assert.equal(first.id, duplicate.id);
  assert.equal(first.view.viewId, duplicate.view.viewId);
  assert.equal((await byName(op.name)).views.length, 1);
  assert.equal(first.control.owner, 'available');
  await admin.denied('OPERATION_CONFLICT', 'create', { ...op, holdOnExit: 'never' });
  await admin.denied('OPERATION_CONFLICT', 'create', { ...op, attach: false });
  const deniedTab = await grant(['read', 'create', 'open'], [], []);
  const scoped = await login(deniedTab.cred);
  await scoped.denied('FORBIDDEN', 'create', { ...fixture, attach: true,
    attachOptions: { tabOf: first.view.viewId.toUpperCase() } });
  const tab = await admin.call('create', { ...fixture, attach: true,
    attachOptions: { tabOf: first.view.viewId.toUpperCase(), readOnly: true } });
  assert.equal(tab.view.kind, 'tab');
  assert.equal(tab.view.windowHandle, first.view.windowHandle);
  assert.equal(tab.view.readOnly, true);
  await close(tab.id);
  await admin.call('close-view', { viewId: first.view.viewId });
  assert.equal((await getView(first.id, first.view.viewId)).state, 'disconnected');
  const replay = await admin.call('create', op);
  assert.equal(replay.view.viewId, first.view.viewId);
  assert.equal((await byName(op.name)).viewerCount, 0);
  await close(first.id);
  console.log('PASS partial create success, concurrent idempotent view launch, tab scope/case, and replay after closing an attached view');

  // A delayed native startup gives cancellation and revocation an explicit
  // window before the session can register and request a view.
  const creator = await grant(['create', 'read', 'open'], [], []);
  const disconnected = await login(creator.cred);
  const delayed = { program: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)', 'VTB_DELAY_VIEW_START'],
    name: 'disconnected-create', attach: true, operationId: randomUUID() };
  async function submitWithoutReply(client, params) {
    client.socket.write(JSON.stringify({ id: 2001, method: 'create', params }) + '\n' +
      JSON.stringify({ id: 2002, method: 'ping', params: {} }) + '\n');
    assert.equal((await client.receive()).id, 2002);
  }
  await submitWithoutReply(disconnected, delayed);
  disconnected.socket.destroy();
  const pending = await until(() => byName(delayed.name));
  assert.deepEqual(pending.views, []);
  const reconnect = await login(creator.cred);
  const retry = await reconnect.call('create', delayed);
  assert.equal(retry.id, pending.id);
  assert.equal(retry.view.state, 'attached');
  await close(retry.id);
  const revocable = await grant(['create', 'read', 'open'], [], []);
  const revoked = await login(revocable.cred);
  const revokedRequest = { ...delayed, name: 'revoked-create', operationId: randomUUID() };
  await submitWithoutReply(revoked, revokedRequest);
  await admin.call('revoke', { principalId: revocable.access.principalId });
  const revokedSession = await until(() => byName(revokedRequest.name));
  assert.deepEqual(revokedSession.views, []);
  await close(revokedSession.id);
  const closingGrant = await grant(['create', 'read', 'open'], [], []);
  const closingPeer = await login(closingGrant.cred);
  const slowFinal = { ...fastScript(0), name: 'closing-revocation', attach: true, holdOnExit: 'always' };
  slowFinal.args.push('VTB_SLOW_FINAL_FLUSH');
  await submitWithoutReply(closingPeer, slowFinal);
  const closing = await until(async () => {
    const item = await byName(slowFinal.name);
    return item?.status === 'closing' && item;
  });
  await admin.call('revoke', { principalId: closingGrant.access.principalId });
  const afterFlush = await until(async () => {
    const item = await byName(slowFinal.name);
    return item?.status === 'exited' && item;
  });
  assert.deepEqual(afterFlush.views, []);
  await close(closing.id);
  console.log('PASS no view launch after disconnect or revocation during native startup and final flush; authorized retry attaches once');

  const normalZero = await admin.call('create', { ...fastScript(0), attach: true, holdOnExit: 'onError' });
  assert.equal(normalZero.status, 'exited');
  assert.equal(normalZero.attachError.code, 'SESSION_EXITED');
  await close(normalZero.id);
  const errorExit = await admin.call('create', { ...fastScript(7), attach: true, holdOnExit: 'onError' });
  assert.equal(errorExit.status, 'exited');
  assert.equal(errorExit.exit.exitCode, 7);
  assert.equal(errorExit.view.state, 'attached');
  assert.equal(errorExit.view.readOnly, true);
  assert.match((await admin.call('snapshot', { session: errorExit.id })).lines.join('\n'), /FINAL_OUTPUT/);
  await close(errorExit.id);

  // Read-only private windows authenticate the already-authorized local
  // operator, while their bound view independently rejects every write.
  const privateCreator = await grant(['create', 'read', 'open', 'secret-use']);
  const recipient = await login(privateCreator.cred);
  const { ref: privateRef } = await admin.call('secret', { value: 'synthetic-private',
    principalId: privateCreator.access.principalId, name: 'VIEW_FIXTURE', purpose: 'create-env' });
  const privatePending = recipient.call('create', { ...fixture, name: 'private-view', attach: true, holdOnExit: 'always',
    envRefs: { VIEW_FIXTURE: privateRef }, attachOptions: { readOnly: true, requestId: 'manual-probe' } });
  const privateSession = await until(async () => {
    const item = await byName('private-view');
    return item?.views.length && item;
  });
  const privateViewId = privateSession.views[0].viewId;
  await observer.denied('FORBIDDEN', 'attach', { session: privateSession.id, viewId: privateViewId, cols: 80, rows: 24 });
  const viewer = await operator();
  const bound = await viewer.call('attach', { session: privateSession.id, viewId: privateViewId, viewerPid: 1, cols: 80, rows: 24 });
  assert.equal(bound.readOnly, true);
  assert.equal(bound.frame.private, true);
  await viewer.call('view-ready', { viewId: privateViewId });
  assert.equal((await privatePending).view.readOnly, true);
  for (const [method, params] of [
    ['human-input', { text: 'should-not-write' }], ['human-takeover', {}], ['human-grant', {}],
    ['human-private', { active: true }], ['resize', { cols: 70, rows: 18 }],
  ]) {
    await viewer.denied('FORBIDDEN', method, { viewId: privateViewId, ...params });
  }
  await observer.denied('PRIVATE_SESSION', 'snapshot', { session: privateSession.id });
  await close(privateSession.id);

  const { ref: endedRef } = await admin.call('secret', { value: 'synthetic-private-exited',
    principalId: privateCreator.access.principalId, name: 'VIEW_FIXTURE', purpose: 'create-env' });
  const privateExit = await recipient.call('create', { ...fastScript(0), name: 'private-exit',
    envRefs: { VIEW_FIXTURE: endedRef }, attach: true, holdOnExit: 'always', attachOptions: { readOnly: true } });
  assert.equal(privateExit.status, 'exited');
  assert.equal(privateExit.view.readOnly, true);
  await observer.denied('PRIVATE_SESSION', 'snapshot', { session: privateExit.id });
  const outsider = await login((await grant(['read', 'open'])).cred);
  await outsider.denied('PRIVATE_SESSION', 'open', { session: privateExit.id });
  const openedAgain = await recipient.call('open', { session: privateExit.id, requestId: 'reopen-private' });
  assert.equal(openedAgain.readOnly, true);
  assert.equal(openedAgain.state, 'attached');
  await close(privateExit.id);
  const privateInteractive = await admin.call('create', { program: process.execPath, holdOnExit: 'always',
    args: ['-e', "process.stdin.resume(); process.stdin.once('data', () => process.exit(0));"] });
  const privateHuman = await operator('human');
  const privateManual = await privateHuman.call('attach', { session: privateInteractive.id, cols: 80, rows: 24 });
  await privateHuman.call('human-private', { viewId: privateManual.viewId, active: true });
  await privateHuman.call('human-input', { viewId: privateManual.viewId, private: true, text: 'finish\r' });
  await until(async () => (await list()).find(item => item.id === privateInteractive.id && item.status === 'exited'));
  assert.equal((await getView(privateInteractive.id, privateManual.viewId)).state, 'disconnected');
  await admin.denied('PRIVATE_SESSION', 'open', { session: privateInteractive.id });
  await observer.denied('PRIVATE_SESSION', 'snapshot', { session: privateInteractive.id });
  await close(privateInteractive.id);
  console.log('PASS fast exit policies and final frame, read-only private recipient, detached interactive privacy and independent observer denial');

  const heldRequest = { program: process.execPath, operationId: randomUUID(), attach: true, holdOnExit: 'always',
    args: ['-e', "process.stdin.resume(); process.stdin.once('data', () => process.exit(0));"] };
  const manualSession = await admin.call('create', heldRequest);
  const manual = await operator('human');
  const manualView = await manual.call('attach', { session: manualSession.id, cols: 80, rows: 24 });
  await manual.call('human-input', { viewId: manualView.viewId, text: 'finish\r' });
  await until(async () => (await list()).find(item => item.id === manualSession.id && item.status === 'exited'));
  const manualFinal = await getView(manualSession.id, manualView.viewId);
  assert.equal(manualFinal.readOnly, true);
  assert.equal(manualFinal.primary, false);
  const endedReplay = await admin.call('create', heldRequest);
  assert.equal(endedReplay.view.viewId, manualSession.view.viewId);
  assert.equal(endedReplay.view.readOnly, true);
  assert.equal(endedReplay.view.primary, false);
  // Leave only the manual view in place for the independent FIFO check.
  await admin.call('close-view', { viewId: manualSession.view.viewId });
  await manual.denied('SESSION_EXITED', 'human-input', { viewId: manualView.viewId, text: 'forbidden' });
  const h1 = await admin.call('create', { ...fastScript(0), attach: true, holdOnExit: 'always' });
  const h2 = await admin.call('create', { ...fastScript(0), attach: true, holdOnExit: 'always' });
  const live = await admin.call('create', { ...fixture, attach: true });
  assert.equal((await getView(h1.id, h1.view.viewId)).state, 'attached');
  assert.equal((await getView(h2.id, h2.view.viewId)).state, 'attached');
  const tabHeld = await admin.call('create', { ...fastScript(0), attach: true, holdOnExit: 'always',
    attachOptions: { tabOf: h1.view.viewId } });
  assert.equal(tabHeld.view.state, 'attached');
  assert.equal(tabHeld.view.windowId, h1.view.windowId);
  assert.equal((await getView(h1.id, h1.view.viewId)).state, 'attached');
  assert.equal((await getView(h2.id, h2.view.viewId)).reason, 'HELD_VIEW_LIMIT');
  assert.equal((await getView(manualSession.id, manualView.viewId)).state, 'attached');
  assert.match((await admin.call('snapshot', { session: h2.id })).lines.join('\n'), /FINAL_OUTPUT/);
  for (const s of [h1, h2, tabHeld, live, manualSession]) await close(s.id);
  console.log('PASS automatic held FIFO, protected tab host, independent live and manual views, read-only exit enforcement');

  async function runCli(args, extra = {}) {
    const { stdout } = await exec(process.execPath, [cliPath, ...args], {
      cwd, env: { ...env, ...extra }, windowsHide: true, timeout: 50000,
    });
    return JSON.parse(stdout);
  }
  const launchArgs = ['--program', process.execPath, '--', 'test/tui-fixture.js'];
  const cliWindow = await runCli(['new', '--attach', ...launchArgs], { VTB_AUTO_ATTACH: '0', VTB_AUTO_TAKEOVER: '0' });
  assert.equal(cliWindow.view.autoTakeover, false);
  const cliTab = await runCli(['new', '--tab-of', cliWindow.view.viewId, '--read-only', ...launchArgs], { VTB_AUTO_ATTACH: 'true' });
  assert.equal(cliTab.view.readOnly, true);
  assert.equal(cliTab.view.windowId, cliWindow.view.windowId);
  const cliHidden = await runCli(['new', '--no-attach', ...launchArgs], { VTB_AUTO_ATTACH: '1' });
  assert.equal(cliHidden.view, undefined);
  await assert.rejects(runCli(['new', ...launchArgs], { VTB_AUTO_ATTACH: 'typo' }),
    error => JSON.parse(error.stderr).error.code === 'INVALID_AUTO_ATTACH');
  for (const s of [cliWindow, cliTab, cliHidden]) await close(s.id);

  const mcp = new Client({ name: 'view integration', version: '1' });
  await mcp.connect(new StdioClientTransport({
    command: process.execPath, args: [cliPath, 'mcp', '--allow-write', '--compact', '--auto-attach'],
    cwd, env: { ...env, VTB_AUTO_ATTACH: '0' }, stderr: 'pipe',
  }));
  try {
    const createTool = (await mcp.listTools()).tools.find(tool => tool.name === 'terminal_create');
    assert.ok(createTool.inputSchema.properties.attachOptions);
    assert.ok(createTool.inputSchema.properties.holdOnExit);
    const create = async args => {
      const result = await mcp.callTool({ name: 'terminal_create', arguments: args });
      assert.ok(!result.isError, JSON.stringify(result));
      return JSON.parse(result.content[0].text);
    };
    const mcpWindow = await create(fixture);
    assert.equal(mcpWindow.view.state, 'attached');
    const mcpTab = await create({ ...fixture, attachOptions: { tabOf: mcpWindow.view.viewId, readOnly: true } });
    assert.equal(mcpTab.view.windowId, mcpWindow.view.windowId);
    const mcpHidden = await create({ ...fixture, attach: false });
    assert.equal(mcpHidden.view, undefined);
    const mcpHeld = await create({ ...fastScript(0), holdOnExit: 'always' });
    assert.equal(mcpHeld.view.readOnly, true);
    for (const s of [mcpWindow, mcpTab, mcpHidden, mcpHeld]) await close(s.id);
  } finally {
    await mcp.close();
  }
  console.log('PASS CLI/MCP attach precedence, nested compact schema, takeover guard and combined hold policy');

  // Simulate a Windows cold launch + identity lookup exceeding the old
  // twelve-second budget. An actual timer failure must return the PTY.
  const [slow, timed] = await Promise.all([
    runCli(['new', '--attach', '--request-id', 'slow-focus', ...launchArgs]),
    runCli(['new', '--attach', '--request-id', 'silent', ...launchArgs]),
  ]);
  assert.equal(slow.view.state, 'attached');
  assert.equal(timed.status, 'running');
  assert.equal(timed.attachError.code, 'ATTACH_TIMEOUT');
  for (const s of [slow, timed]) await close(s.id);
  console.log('PASS cold identity budget and actual attach timeout return independent PTY/attachment receipts');
}, { NODE_OPTIONS: '--import=' + loader, VTB_MAX_VIEWS: '3', VTB_RETAIN_VIEWS: '2' });
