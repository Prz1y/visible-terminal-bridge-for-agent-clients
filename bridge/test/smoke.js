import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pty from 'node-pty';
import xterm from '@xterm/headless';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { connect, isolatedEnvironment, removeEmptyRuntime, startupTimeout, waitForExit } from './wire.js';

const exec = promisify(execFile);
const directory = fileURLToPath(new URL('../', import.meta.url));
const cliPath = path.join(directory, 'src', 'cli.js');
const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'vtb-smoke-'));
const env = isolatedEnvironment(runtime);
const windows = process.platform === 'win32';
const desktop = process.argv.includes('--windows');
const shell = windows ? 'powershell.exe' : '/bin/sh';
let viewer;
let otherViewer;
let viewerExited = false;
let mcp;
let passed = false;

async function cli(...args) {
  const { stdout } = await exec(process.execPath, [cliPath, ...args], {
    cwd: directory, env, windowsHide: true, timeout: args[0] === 'new' ? startupTimeout : 20000, maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

async function expectError(code, ...args) {
  await assert.rejects(() => cli(...args), error => {
    assert.equal(JSON.parse(error.stderr).error.code, code);
    return true;
  });
}

async function eventually(check, description, timeout = 8000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${description}`);
}

async function waitText(session, text) {
  const result = await cli('wait', session, '--text', text, '--timeout', '8000');
  assert.equal(result.matched, true, `Expected screen text ${text}`);
  return result.snapshot;
}

async function mcpStart(write, settings = {}) {
  const client = new Client({ name: 'bridge-smoke-client', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cliPath, 'mcp', ...(write ? ['--allow-write'] : []), '--agent', 'smoke-mcp'],
    cwd: directory, env: { ...env, ...settings }, stderr: 'pipe',
  }));
  return client;
}

async function mcpCall(name, args = {}) {
  const result = await mcp.callTool({ name, arguments: args });
  assert.equal(Boolean(result.isError), false, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

async function mcpError(code, name, args) {
  const result = await mcp.callTool({ name, arguments: args });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).code, code);
}

function gone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}

async function testSecrets() {
  const value = randomBytes(32).toString('hex') + ' !%$&=';
  const digest = createHash('sha256').update(value).digest('hex');
  const run = exec(process.execPath, [cliPath, 'secret', '--stdin'], { cwd: directory, env, windowsHide: true });
  run.child.stdin.end(value + '\r\n');
  const { stdout, stderr } = await run;
  const { ref } = JSON.parse(stdout);
  const envRefs = { VTB_TEST_SECRET: ref };
  const args = ['test/env-fixture.js', digest];
  await expectError('INVALID_ENV', 'new', '--env-ref', `1BAD=${ref}`);
  const created = await mcpCall('terminal_create', { program: process.execPath, args, envRefs, wsl: windows });
  await mcpError('INVALID_SECRET_REF', 'terminal_create', { program: process.execPath, args, envRefs });
  const session = created.id;
  await waitText(session, 'ENV_OK');
  const final = await eventually(async () => {
    const screen = await mcpCall('terminal_snapshot', { session, history: 100 });
    return screen.status === 'exited' && screen;
  }, 'structured program exit');
  assert.equal(final.exit.exitCode, 0);
  assert.ok(final.history.length > 0);
  const evidence = [stdout, stderr, created, final, await mcpCall('terminal_list'), await mcpCall('terminal_info'),
    ...await Promise.all(['broker.json', 'broker.log'].map(file => fs.readFile(path.join(runtime, file), 'utf8')))];
  assert.ok(!JSON.stringify(evidence).includes(value), 'Secret leaked into command output, registration or logs');
  await cli('forget', session);
  console.log('PASS one-use stdin reference, child environment, argv, screen/history, log and registration checks');
}

// Collect only lifecycle/identity metadata. A missing viewer, a dead PTY and
// a dead WT host are different failures, even when they coincide.
async function testWindows(first, second, lease, registration, credential) {
  const witness = await connect(registration.endpoint);
  try {
    const hello = await witness.call('hello', {
      ...credential, minProtocol: 3, maxProtocol: 3, lifecycleEvents: true,
      permissionProfile: env.CODEX_PERMISSION_PROFILE ?? null,
    });
    assert.equal(hello.brokerInstanceId, registration.brokerInstanceId);
    assert.equal(hello.pid, registration.pid);
    return await exerciseWindows(first, second, lease, witness, hello);
  } finally {
    witness.socket.destroy();
  }
}

function processState(pid) {
  if (!pid) return 'unreported';
  try { return gone(pid) ? 'gone' : 'present'; }
  catch (error) { return error.code ?? 'unknown'; }
}

async function exerciseWindows(first, second, lease, witness, hello) {
  const session = first.id;
  const secondSession = second.id;
  // Two transient clients racing to open the same view must share its handshake.
  const launches = Promise.all([cli('open', session), mcpCall('terminal_attach', { session })]);
  await eventually(async () => (await cli('list')).find(item => item.id === session)
    .views.some(view => view.state === 'opening'), 'pending launch in list');
  const [a, retry] = await launches;
  assert.equal(a.state, 'attached');
  assert.equal(a.viewId, retry.viewId);
  const explicit = await mcpStart(true, { VTB_AUTO_TAKEOVER: '0' });
  try {
    const guarded = await explicit.callTool({ name: 'terminal_attach', arguments: { session } });
    assert.ok(!guarded.isError);
    const view = JSON.parse(guarded.content[0].text);
    assert.equal(view.state, 'attached');
    assert.equal(view.autoTakeover, false);
    assert.notEqual(view.viewId, a.viewId);
    const again = await exec(process.execPath, [cliPath, 'open', session], {
      cwd: directory, env: { ...env, VTB_AUTO_TAKEOVER: '0' }, windowsHide: true, timeout: 20000,
    });
    assert.equal(JSON.parse(again.stdout).viewId, view.viewId);
    assert.equal((await cli('close-view', view.viewId)).state, 'disconnected');
    console.log('PASS MCP and CLI reuse a guarded WT view separately from the default view');
  } finally { await explicit.close(); }
  const b = await mcpCall('terminal_attach', { session: secondSession });
  assert.equal(b.state, 'attached');
  assert.notEqual(a.windowId, b.windowId);
  assert.ok(a.windowHandle && b.windowHandle);
  assert.notEqual(a.windowHandle, b.windowHandle);
  assert.notEqual(a.viewerPid, b.viewerPid);
  const listed = await mcpCall('terminal_list', { status: 'active' });
  for (const view of [a, b]) {
    const item = listed.find(item => item.id === view.sessionId);
    assert.equal(item.viewerCount, 1);
    assert.equal(item.control.owner, 'agent', 'The visible terminal received input during launch');
    assert.equal(item.views.find(v => v.viewId === view.viewId).primary, true);
    assert.equal(gone(view.viewerPid), false);
  }
  const tab = await cli('open', secondSession, '--tab-of', a.viewId);
  assert.equal(tab.state, 'attached');
  assert.equal(tab.windowId, a.windowId);
  assert.equal(tab.windowHandle, a.windowHandle);
  assert.equal(tab.primary, false);
  for (const view of [b, a, tab]) {
    const result = view === b ? await cli('focus', view.viewId) :
      await mcpCall('terminal_focus', { viewId: view.viewId });
    assert.ok(['focused', 'foreground-denied', 'tab-selection-unsupported'].includes(result.reason), result.reason);
    assert.equal(result.focused, result.reason === 'focused');
    console.log(`Windows Terminal ${view.kind} ${view.viewId}: ${result.reason}`);
  }
  async function checkpoint(stage) {
    const sessions = await witness.call('list');
    const trace = sessions.map(({ id, pid, status, control, views }) => ({
      sessionId: id, pid, pty: processState(pid), status, owner: control.owner, generation: control.generation,
      views: views.map(view => ({ ...view, viewer: processState(view.viewerPid), host: processState(view.windowPid) })),
    }));
    console.log(JSON.stringify({ stage, at: new Date().toISOString(), brokerInstanceId: hello.brokerInstanceId,
      brokerPid: hello.pid, sessions: trace, lifecycle: witness.events.splice(0) }));
    // WT can host several windows in one process. Check this exact HWND,
    // without changing focus, when a tab has disappeared.
    if (gone(tab.viewerPid)) {
      const host = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
        path.join(directory, 'src', 'windows-focus.ps1'), '-WindowHandle', String(tab.windowHandle),
        '-WindowPid', String(tab.windowPid)], { windowsHide: true, timeout: 5000 })
        .then(({ stdout }) => JSON.parse(stdout), () => ({ reason: 'host-check-unavailable' }));
      console.log(JSON.stringify({ stage, expectedHandle: tab.windowHandle, host }));
    }
    return sessions;
  }

  await checkpoint('before-close-B');
  const detached = await mcpCall('terminal_close_view', { viewId: b.viewId });
  assert.equal(detached.state, 'disconnected');
  await eventually(() => gone(b.viewerPid), 'dedicated window viewer exit');
  await expectError('NOT_ATTACHED', 'focus', b.viewId);
  assert.equal((await checkpoint('after-close-B/before-close-A')).find(item => item.id === secondSession)
    .views.find(view => view.viewId === tab.viewId).primary, true);
  await cli('close-view', a.viewId);
  await eventually(() => gone(a.viewerPid), 'first viewer exit');
  await checkpoint('after-close-A/before-reopen-A');
  const reopened = await cli('open', session);
  const after = await checkpoint('after-reopen-A');
  const bSession = after.find(item => item.id === secondSession);
  const surviving = bSession?.views.find(view => view.viewId === tab.viewId);
  const marker = 'VTB_TAB_PTY_' + randomUUID();
  const reply = await witness.request('input', { session: secondSession, lease, line: 'echo ' + marker });
  const responsive = !reply.error && await eventually(async () => {
    const screen = await witness.call('snapshot', { session: secondSession });
    return screen.pid === second.pid && screen.lines.some(line => line.trim() === marker);
  }, 'the original second shell responds after reopening A');
  console.log(JSON.stringify({ stage: 'B-response', pid: second.pid, responsive, error: reply.error?.code }));
  assert.equal(reopened.state, 'attached');
  assert.notEqual(reopened.viewId, a.viewId);
  assert.equal(gone(tab.viewerPid), false, 'The WT tab viewer exited during detach or reopen');
  assert.equal(surviving?.state, 'attached');
  assert.equal(surviving.primary, true);
  assert.equal(surviving.viewerPid, tab.viewerPid);
  assert.equal(surviving.windowHandle, tab.windowHandle);
  assert.equal(responsive, true, 'The original second shell no longer accepts its lease');
  for (const original of [first, second]) {
    const item = after.find(entry => entry.id === original.id);
    assert.equal(item?.status, 'running');
    assert.equal(item.pid, original.pid);
    assert.equal(gone(original.pid), false);
    const before = listed.find(entry => entry.id === original.id);
    assert.equal(item.control.owner, 'agent', 'The visible terminal received input during focus or reopen');
    assert.equal(item.control.generation, before.control.generation);
  }
  console.log('PASS simultaneous open, two persistent WT windows, tab, primary succession, detach and reopen');
  const watching = await cli('open', session, '--read-only');
  assert.equal(watching.state, 'attached');
  assert.equal(watching.readOnly, true);
  assert.equal(watching.primary, false);
  assert.ok(watching.windowHandle && reopened.windowHandle);
  assert.notEqual(watching.viewId, reopened.viewId);
  assert.notEqual(watching.windowHandle, reopened.windowHandle);
  assert.equal(gone(watching.viewerPid), false);
  const observed = await witness.call('list');
  const observedA = observed.find(item => item.id === session);
  assert.equal(observedA.views.find(view => view.viewId === reopened.viewId).primary, true);
  assert.equal(observedA.control.generation, after.find(item => item.id === session).control.generation);
  await cli('close-view', watching.viewId);
  await eventually(() => gone(watching.viewerPid), 'WT observer exits on its own');
  assert.equal(gone(reopened.viewerPid), false);
  assert.equal(gone(tab.viewerPid), false);
  assert.equal(gone(first.pid) || gone(second.pid), false);
  console.log('PASS separate read-only WT viewer leaves both sessions, primary and control intact');
  return { reopened, tab };
}

async function testFailedLaunch() {
  // Force a missing explicit path even when a portable launcher exists on PATH.
  const foreground = exec(process.execPath, [cliPath, 'start', '--foreground'], {
    cwd: directory, env: { ...env, VTB_WT_PATH: path.join(runtime, 'wt.exe') }, windowsHide: true, timeout: 30000,
  });
  await eventually(async () => (await cli('info')).brokerRunning, 'user-started foreground broker');
  await expectError('BROKER_RUNNING', 'start', '--foreground');
  const created = await cli('new', '--program', 'cmd.exe', '--', '/d', '/q');
  const first = await cli('open', created.id);
  assert.equal(first.reason, 'LAUNCH_FAILED');
  const retry = await mcpCall('terminal_attach', { session: created.id });
  assert.equal(retry.state, 'failed');
  assert.notEqual(retry.viewId, first.viewId);
  const [item] = await cli('list');
  assert.equal(item.viewerCount, 0);
  assert.equal(item.views.length, 2);
  assert.equal(item.pid, created.pid);
  assert.equal(item.status, 'running');
  await cli('close', created.id);
  await cli('stop');
  assert.equal(JSON.parse((await foreground).stdout).running, true);
  console.log('PASS WT launch failure and retry retain the PTY without attached viewers');
}

try {
  assert.ok(!desktop || windows, 'The desktop smoke requires Windows Terminal');
  const offline = await cli('info');
  assert.equal(offline.brokerRunning, false);
  assert.equal(offline.cliPath, cliPath);
  assert.equal(offline.nodePath, process.execPath);
  mcp = await mcpStart(false);
  const readTools = (await mcp.listTools()).tools.map(tool => tool.name);
  assert.deepEqual(readTools.sort(), ['terminal_events', 'terminal_info', 'terminal_list', 'terminal_logs',
    'terminal_operation_status', 'terminal_output', 'terminal_replay', 'terminal_secret_status', 'terminal_snapshot', 'terminal_wait']);
  assert.deepEqual(await mcpCall('terminal_info'), { ...offline, writeEnabled: false });
  const created = await cli('new', '--name', 'smoke-shell', '--program', shell, '--', ...(windows ? ['-NoLogo', '-NoProfile'] : []));
  const session = created.id;
  const leaseA = (await cli('acquire', session, '--agent', 'smoke-cli-a')).lease;
  assert.equal((await mcpCall('terminal_snapshot', { session })).pid, created.pid);
  await mcp.close();
  mcp = await mcpStart(true);
  const online = await mcpCall('terminal_info');
  assert.equal(online.access.role, 'agent');
  assert.equal(online.runtimeDirectory, runtime);
  assert.equal(offline.brokerInstanceId, null);
  assert.equal(offline.health.status, 'offline');
  assert.equal(online.health.status, 'ready');
  const features = online.capabilities.features;
  assert.ok(features.includes('input.handoff') && features.includes('create.once'));
  assert.deepEqual(online, { ...offline, transport: 'local', capabilities: { ...offline.capabilities, features },
    brokerRunning: true, writeEnabled: true, access: online.access,
    brokerInstanceId: online.brokerInstanceId, health: online.health });
  const registration = JSON.parse(await fs.readFile(path.join(runtime, 'broker.json'), 'utf8'));
  assert.equal(online.brokerInstanceId, registration.brokerInstanceId);
  assert.equal(online.health.pid, registration.pid);
  assert.ok(!Object.hasOwn(registration, 'token'));
  const credential = JSON.parse(await fs.readFile(path.join(runtime, 'operator.json'), 'utf8'));
  assert.ok(!JSON.stringify(online).includes(credential.token));
  assert.ok(!JSON.stringify(online).includes(leaseA));
  const createdViaMcp = await mcpCall('terminal_create', { name: 'smoke-mcp-created',
    program: windows ? 'cmd.exe' : '/bin/sh', args: windows ? ['/d', '/q'] : [], cwd: directory });
  const secondSession = createdViaMcp.id;
  const secondLease = (await cli('acquire', secondSession, '--agent', 'smoke-cli-second')).lease;
  await mcpError('AGENT_CONTROL', 'terminal_close', { session: secondSession, lease: secondLease, confirm: true });
  await mcpError('SESSION_ACTIVE', 'terminal_forget', { session: secondSession });
  await expectError('SESSION_ACTIVE', 'forget', secondSession);
  console.log('PASS offline/online discovery, read-only defaults, exact owner and exited-only protection');
  const before = await cli('read', session);
  const initial = windows
    ? "$bridgeValue=41; Write-Output ('BRIDGE_'+'AGENT_A')"
    : "bridgeValue=41; printf '%s%s\\n' BRIDGE_ AGENT_A";
  const firstReceipt = await cli('line', session, '--lease', leaseA, '--text', initial, '--until', 'BRIDGE_AGENT_A');
  assert.equal(firstReceipt.reason, 'matched');
  assert.ok(firstReceipt.snapshot.revision > firstReceipt.beforeRevision);
  const first = firstReceipt.snapshot;
  assert.equal(first.pid, created.pid);
  const delta = await cli('read', session, '--since', String(before.revision));
  assert.equal(delta.incremental, true);
  assert.ok(delta.changes.some(change => change.text.includes('BRIDGE_AGENT_A')));
  await expectError('AGENT_CONTROL', 'acquire', session, '--agent', 'smoke-cli-b');
  await expectError('SESSIONS_RUNNING', 'stop');
  console.log('PASS CLI session persistence, incremental reading, and exclusive agent lease');

  // Launch the actual human client inside a second PTY. Its rendered ANSI
  // frames are parsed again here to verify what a visible terminal receives.
  const visible = new xterm.Terminal({ cols: 120, rows: 35, allowProposedApi: true });
  viewer = pty.spawn(process.execPath, [cliPath, 'attach', session], { cols: 120, rows: 35, cwd: directory, env, useConptyDll: windows });
  viewer.onData(data => visible.write(data));
  viewer.onExit(() => { viewerExited = true; });
  const visibleText = () => {
    const buffer = visible.buffer.active;
    return Array.from({ length: visible.rows }, (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) || '').join('\n');
  };
  const statusLine = () => visible.buffer.active.getLine(visible.buffer.active.baseY + visible.rows - 1)?.translateToString(true) || '';
  await eventually(() => visibleText().includes('BRIDGE_AGENT_A'), 'agent output in the attached human view');
  await eventually(async () => {
    const { size } = await cli('read', session);
    return size.cols === 120 && size.rows === 34;
  }, 'human viewer resize with one reserved status row');
  await eventually(() => statusLine().includes('AGENT smoke-cli-a') && statusLine().includes('Ctrl+] c Copy  t Take over'),
    'the bottom status bar displays the active agent and shortcut hints');
  assert.ok(visible.buffer.active.cursorY < visible.rows - 1, 'The shell cursor remains above the status bar');
  assert.equal((await cli('read', session)).control.owner, 'agent', 'Passive viewing must preserve the current lease');
  // A focus event is generated by the viewing terminal, not by the human.
  viewer.write('\x1b[I');
  viewer.write('\x1b[O');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal((await cli('read', session)).control.owner, 'agent');

  // Exercise the real CLI and a second native terminal. A read-only view
  // keeps a local copy/scroll position, even on a much smaller display.
  const observer = new xterm.Terminal({ cols: 94, rows: 28, allowProposedApi: true });
  const watchText = () => Array.from({ length: observer.rows }, (_, row) =>
    observer.buffer.active.getLine(observer.buffer.active.baseY + row)?.translateToString(true) || '').join('\n');
  otherViewer = pty.spawn(process.execPath, [cliPath, 'attach', session, '--read-only'],
    { cols: 94, rows: 28, cwd: directory, env, useConptyDll: windows });
  otherViewer.onData(data => observer.write(data));
  let watchExited = false;
  otherViewer.onExit(() => { watchExited = true; });
  await eventually(() => watchText().includes('READ ONLY  AGENT smoke-cli-a') &&
    watchText().includes('Ctrl+] c Copy  u History'), 'read-only status');
  const watched = (await cli('list')).find(item => item.id === session);
  const watch = watched.views.find(view => view.readOnly);
  assert.equal(watch.primary, false);
  assert.equal(watch.state, 'attached');
  assert.ok(!watchText().includes(watch.viewId.slice(0, 8)), 'The title carries view IDs outside the screen');
  assert.deepEqual(watched.size, { cols: 120, rows: 34 });
  await cli('line', session, '--lease', leaseA, '--text', windows
    ? "1..56 | ForEach-Object { 'VTB_HISTORY_' + $_ }"
    : 'i=1; while [ "$i" -le 56 ]; do echo VTB_HISTORY_$i; i=$((i+1)); done', '--until', 'VTB_HISTORY_56');
  otherViewer.write('\x1b[<64;8;4M');
  await eventually(() => watchText().includes('History | 3 lines back'), 'wheel opens local history');
  otherViewer.write('\x1b[<65;8;4M');
  await eventually(() => watchText().includes('Ctrl+] c Copy  u History'), 'wheel returns to live');
  otherViewer.write('FORBIDDEN\r\x1dt\x1dg\x1dc');
  await eventually(() => watchText().includes('Copy | 0'), 'frozen native view');
  otherViewer.write('\x1b[5~');
  await eventually(() => watchText().includes('VTB_HISTORY_12'), 'historical output in the observer');
  observer.resize(90, 26);
  otherViewer.resize(90, 26);
  otherViewer.write('\x1dl');
  await eventually(() => watchText().includes('Ctrl+] c Copy  u'), 'return to live display');
  const stillControlled = await cli('read', session);
  assert.equal(stillControlled.control.generation, watched.control.generation);
  assert.deepEqual(stillControlled.size, watched.size);
  assert.ok(!stillControlled.lines.join('\n').includes('FORBIDDEN'));
  otherViewer.write('\x1dd');
  await eventually(() => watchExited, 'read-only viewer detach');
  otherViewer = undefined;
  observer.dispose();
  console.log('PASS native read-only viewer, local history, copy freeze, resize isolation and live return');

  let secondOutput = '';
  let secondExited = false;
  otherViewer = pty.spawn(process.execPath, [cliPath, 'attach', secondSession], { cols: 120, rows: 35, cwd: directory, env, useConptyDll: windows });
  otherViewer.onData(data => { secondOutput += data; });
  otherViewer.onExit(() => { secondExited = true; });
  await eventually(() => secondOutput.includes('AGENT smoke-cli-second'), 'independent second status bar');
  const human = windows
    ? "Write-Output ('BRIDGE_HUMAN_'+$bridgeValue)"
    : "printf '%s%s\\n' BRIDGE_HUMAN_ \"$bridgeValue\"";
  viewer.write(human[0]);
  await eventually(async () => (await cli('read', session)).control.owner === 'human', 'automatic human takeover');
  await eventually(() => statusLine().includes('YOU   Ctrl+] c Copy  g Hand off'), 'the status bar updates when a human takes control');
  await expectError('LEASE_REVOKED', 'line', session, '--lease', leaseA, '--text', 'echo UNEXPECTED_WRITE');
  await expectError('HUMAN_CONTROL', 'acquire', session, '--agent', 'smoke-cli-b');
  await mcpError('LEASE_REVOKED', 'terminal_close', { session, lease: leaseA, confirm: true });
  const other = (await cli('list')).find(item => item.id === secondSession);
  assert.equal(other.control.agent, 'smoke-cli-second');
  assert.equal(other.views[0].kind, 'manual');
  assert.equal((await cli('focus', other.views[0].viewId)).reason, 'unsupported-host');
  await cli('close-view', other.views[0].viewId);
  await eventually(() => secondExited, 'manual viewer returns to its caller');
  otherViewer = undefined;
  viewer.write(`${human.slice(1)}\r`);
  assert.equal((await waitText(session, 'BRIDGE_HUMAN_41')).pid, created.pid);
  await eventually(() => visibleText().includes('BRIDGE_HUMAN_41'), 'human result on the visible viewer');
  viewer.write('\x1d');
  await eventually(() => statusLine().includes('g Hand off  d Detach'), 'the prefix menu appears in the bottom bar');
  viewer.write('g');
  await eventually(async () => (await cli('read', session)).control.owner === 'available', 'explicit human grant');
  await eventually(() => statusLine().includes('AVAILABLE   Ctrl+] c Copy  t Take over'), 'the status bar displays the available state');
  const leaseB = (await cli('acquire', session, '--agent', 'smoke-cli-b')).lease;
  assert.notEqual(leaseA, leaseB);
  assert.equal((await cli('read', session)).control.agent, 'smoke-cli-b');
  await eventually(() => statusLine().includes('AGENT smoke-cli-b'), 'the status bar displays the new agent');
  await cli('line', session, '--lease', leaseB, '--text', windows
    ? "Write-Output ('BRIDGE_RESUMED_'+($bridgeValue+1))"
    : "printf '%s%s\\n' BRIDGE_RESUMED_ \"$((bridgeValue+1))\"");
  await waitText(session, 'BRIDGE_RESUMED_42');
  console.log('PASS actual attach client, human priority, stale-lease rejection and explicit handoff');

  visible.resize(110, 24);
  viewer.resize(110, 24);
  await eventually(async () => {
    const { size } = await cli('read', session);
    return size.cols === 110 && size.rows === 23;
  }, 'the PTY follows the resized content viewport');
  await eventually(() => statusLine().includes('AGENT smoke-cli-b'), 'the status bar follows the bottom row on resize');
  assert.ok(visible.buffer.active.cursorY < visible.rows - 1);
  console.log('PASS ownership and shortcut status bar, prefix indicator, cursor placement and resize');

  await cli('line', session, '--lease', leaseB, '--text', 'node test/tui-fixture.js');
  const tui = await waitText(session, 'BRIDGE_TUI_READY');
  assert.equal(tui.buffer, 'alternate');
  await eventually(() => visibleText().includes('BRIDGE_TUI_READY'), 'TUI in the human view');
  assert.equal(tui.size.rows, 23);
  assert.ok(statusLine().includes('AGENT smoke-cli-b'), 'The status bar stays visible in a full-screen TUI');
  assert.ok(tui.lines.every(line => !line.includes('AGENT smoke-cli-b')), 'The PTY screen excludes the viewer status bar');
  assert.equal((await cli('key', session, '--lease', leaseB, 'left', '--observe')).reason, 'observed');
  await waitText(session, 'BRIDGE_TUI_LEFT');
  const quiet = await cli('key', session, '--lease', leaseB, 'tab', '--quiet', '150');
  assert.equal(quiet.reason, 'quiet');
  assert.ok(quiet.snapshot.lines.join('\n').includes('BRIDGE_TUI_TAB'));
  await cli('key', session, '--lease', leaseB, 'esc');
  await waitText(session, 'BRIDGE_TUI_ESC');
  await cli('key', session, '--lease', leaseB, 'ctrl-c');
  await eventually(async () => (await cli('read', session)).buffer === 'normal', 'TUI exit by Ctrl+C');
  await cli('release', session, '--lease', leaseB);
  console.log('PASS alternate-screen TUI, cursor/key interaction and Ctrl+C');

  const leaseMcp = (await mcpCall('terminal_acquire', { session })).lease;
  assert.equal((await mcpCall('terminal_snapshot', { session })).pid, created.pid);
  const quick = await mcpCall('terminal_input', { session, lease: leaseMcp, line: windows
    ? "Write-Output ('BRIDGE_'+'MCP_OK')" : "printf '%s%s\\n' BRIDGE_ MCP_OK" });
  assert.equal((await mcpCall('terminal_wait', { session, text: 'BRIDGE_MCP_OK' })).matched, true);
  assert.deepEqual(Object.keys(quick).sort(), ['revision', 'session', 'submitted']);
  await mcpError('INVALID_WAIT', 'terminal_input', { session, lease: leaseMcp, line: 'exit',
    observe: { quietMs: 500, timeoutMs: 100 } });
  const delayed = await mcpCall('terminal_input', { session, lease: leaseMcp,
    line: windows ? "Start-Sleep -Milliseconds 350; Write-Output ('OUTPUT_'+'LATE')" : "sleep 1; echo OUTPUT_''LATE",
    observe: { text: 'OUTPUT_LATE', timeoutMs: 5000 } });
  assert.equal(delayed.reason, 'matched');
  assert.ok(delayed.snapshot.lines.join('\n').includes('OUTPUT_LATE'));
  const timeout = await mcpCall('terminal_input', { session, lease: leaseMcp,
    line: windows ? '$bridgeValue++' : 'bridgeValue=$((bridgeValue+1))', observe: { text: 'NEVER_EMITTED', timeoutMs: 300 } });
  assert.equal(timeout.reason, 'timeout');
  assert.equal(timeout.snapshot.status, 'running');
  console.log('PASS quick receipt, change, quiet, delayed literal and bounded timeout');
  assert.equal((await mcpCall('terminal_snapshot', { session })).pid, created.pid);
  await mcpCall('terminal_release', { session, lease: leaseMcp });
  await testSecrets();
  await mcp.close();
  mcp = await mcpStart(true);
  assert.equal((await cli('read', createdViaMcp.id)).pid, createdViaMcp.pid);
  console.log('PASS real stdio MCP discovery, read-only default, session creation and cross-client operation');

  await assert.rejects(() => exec(process.execPath, [cliPath, 'list'], { cwd: directory,
    env: { ...env, CODEX_PERMISSION_PROFILE: ':workspace' }, windowsHide: true }), error => {
    assert.equal(JSON.parse(error.stderr).error.code, 'RESTRICTED_PROFILE');
    return true;
  });
  console.log('PASS restricted Codex profile is rejected');

  viewer.write('\x1dd');
  await eventually(() => viewerExited, 'human viewer detach');
  visible.dispose();
  assert.equal((await cli('read', session)).pid, created.pid);
  const lease = (await mcpCall('terminal_acquire', { session })).lease;
  assert.equal((await mcpCall('terminal_snapshot', { session })).pid, created.pid);
  const views = desktop && await testWindows(created, createdViaMcp, secondLease, registration, credential);
  const preserved = await mcpCall('terminal_input', { session, lease,
    line: windows ? "Write-Output ('ONCE_'+$bridgeValue)" : 'echo ONCE_$bridgeValue', observe: { text: 'ONCE_42' } });
  assert.equal(preserved.reason, 'matched');
  assert.equal(preserved.snapshot.pid, created.pid);
  await mcpError('CONFIRM_REQUIRED', 'terminal_close', { session, lease });
  await mcpError('LEASE_REVOKED', 'terminal_close', { session, lease: leaseMcp, confirm: true });
  await mcpError('SESSION_NOT_FOUND', 'terminal_close', { session: randomUUID(), lease, confirm: true });
  const closed = await mcpCall('terminal_close', { session, lease, confirm: true });
  assert.equal(closed.status, 'exited');
  assert.equal(closed.closeRequested, true);
  assert.equal(closed.pending, false);
  assert.ok(closed.exit);
  await eventually(() => gone(created.pid), 'actual PTY process exit');
  if (views) {
    await eventually(() => gone(views.reopened.viewerPid), 'MCP close cleans up the viewer');
    assert.equal(gone(views.tab.viewerPid), false);
  }
  assert.deepEqual(await mcpCall('terminal_close', { session }), closed);
  assert.equal((await cli('list')).length, 2);
  assert.deepEqual((await mcpCall('terminal_list', { status: 'active' })).map(s => s.id), [secondSession]);
  assert.deepEqual((await cli('list', '--status', 'exited')).map(s => s.id), [session]);
  assert.equal((await mcpCall('terminal_snapshot', { session })).status, 'exited');
  await mcpCall('terminal_forget', { session });
  const replacement = await cli('new', '--name', created.name, '--program', shell, '--', ...(windows ? ['-NoProfile'] : []));
  await mcpError('SESSION_NOT_FOUND', 'terminal_close', { session, confirm: true, lease });
  assert.equal((await cli('read', replacement.id)).status, 'running');
  assert.equal((await cli('close', replacement.id)).status, 'exited');
  await expectError('SESSIONS_RUNNING', 'stop');
  console.log('PASS authorized MCP close, actual exit, retry, filters, forget, stale ID and stop refusal');

  await cli('line', secondSession, '--lease', secondLease, '--text', 'echo BRIDGE_SECOND_SHELL_OK');
  await eventually(async () => (await cli('read', secondSession)).lines.some(line => line.trim() === 'BRIDGE_SECOND_SHELL_OK'),
    'the second shell actually emitted its command output');
  const failed = await cli('line', secondSession, '--lease', secondLease, '--text', 'exit 17', '--until-exit');
  assert.equal(failed.reason, 'session-exited');
  assert.equal(failed.snapshot.exit.exitCode, 17);
  if (views) await eventually(() => gone(views.tab.viewerPid), 'WT tab viewer exit');
  console.log(`PASS independent ${windows ? 'Windows CMD' : 'Unix shell'} lease and immediate nonzero exit observation`);
  await cli('stop');
  await waitForExit(registration.pid);
  await eventually(async () => (await fs.readdir(runtime)).every(name => name === 'broker.log'), 'broker registration removal');
  console.log('PASS viewer detach preserves the PTY and explicit shutdown removes the broker registration');
  if (desktop) await testFailedLaunch();
  passed = true;
} catch (error) {
  console.error(error);
  console.error(`Isolated runtime retained for diagnosis: ${runtime}`);
} finally {
  await mcp?.close().catch(() => {});
  otherViewer?.write('\x1dd');
  if (viewer && !viewerExited) {
    viewer.write('\x1dd');
    await new Promise(resolve => setTimeout(resolve, 300));
    if (!viewerExited) viewer.kill();
  }
  // Cleanup is confined to this test's uniquely created broker and sessions.
  try {
    const sessions = await cli('list');
    for (const session of sessions.filter(value => value.status === 'running')) await cli('close', session.id);
    await eventually(async () => (await cli('list')).every(value => value.status === 'exited'), 'test-session cleanup', 4000);
    await cli('stop');
  } catch { /* The broker may already have stopped. */ }
  if (passed) {
    for (const name of ['broker.log', 'broker.json']) await fs.rm(path.join(runtime, name), { force: true });
    await removeEmptyRuntime(runtime);
  }
  // node-pty on Windows can keep native worker handles after a PTY exits.
  process.exit(passed ? 0 : 1);
}
