import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import xterm from '@xterm/headless';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startPty } from '../src/pty.js';
import { TerminalSession } from '../src/session.js';
import { cliPath, connect, cwd, exec, isolated, isolatedEnvironment, removeEmptyRuntime, startupTimeout } from './wire.js';

const windows = process.platform === 'win32';
const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'vtb-lifecycle-'));
const env = { ...isolatedEnvironment(runtime), VTB_MAX_SESSIONS: '2', VTB_MAX_VIEWS: '2',
  VTB_RETAIN_SESSIONS: '1', VTB_RETAIN_VIEWS: '1' };
const file = (...parts) => path.join(runtime, ...parts);
const json = async name => JSON.parse(await fs.readFile(file(name), 'utf8'));
const fixture = path.join(cwd, 'test', 'lifetime-fixture.js');
const foreign = 'client-' + randomUUID() + '.json';
const sockets = new Set();
let viewer, mcp, foreground;

function run(args, extra) {
  return exec(process.execPath, [cliPath, ...args], { cwd, env: { ...env, ...extra }, windowsHide: true,
    timeout: args[0] === 'start' ? startupTimeout : 22000 });
}
async function cli(...args) {
  return JSON.parse((await run(args)).stdout);
}
async function rejected(code, args, extra) {
  await assert.rejects(run(args, extra), error => JSON.parse(error.stderr).error.code === code);
}
function gone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}
async function until(check, description, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(40);
  }
  throw Error('Timeout waiting for ' + description);
}
async function peer(credential = 'operator.json', lifecycleEvents = false) {
  const reg = await json('broker.json');
  const client = await connect(reg.endpoint);
  sockets.add(client.socket);
  client.socket.once('close', () => sockets.delete(client.socket));
  const params = { minProtocol: 3, maxProtocol: 3, lifecycleEvents, ...await json(credential) };
  const hello = await client.request('hello', params, { brokerInstanceId: reg.brokerInstanceId });
  assert.equal(hello.result?.brokerInstanceId, reg.brokerInstanceId);
  return client;
}
async function race() {
  const starts = [run(['start']), run(['start'])];
  const results = await Promise.allSettled(starts);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  const [a, b] = results.map(result => JSON.parse(result.value.stdout));
  const info = await cli('info');
  const reg = await json('broker.json');
  assert.equal(info.health.status, 'ready');
  assert.equal(info.health.launch, 'auto');
  assert.equal(info.runtimeDirectory, runtime);
  assert.equal(info.health.pid, reg.pid);
  assert.deepEqual(await fs.readdir(file('broker.owner')), [reg.pid + '.' + reg.brokerInstanceId]);
  assert.match(reg.brokerInstanceId, /^[a-f0-9-]{36}$/);
  for (const reply of [a, b, info]) {
    assert.equal(reply.brokerInstanceId, reg.brokerInstanceId);
    assert.equal(reply.runtimeId, reg.runtimeId);
    assert.equal(reply.health.pid, reg.pid);
  }
  assert.ok(!gone(reg.pid));
  if (windows) {
    const filter = starts.map(item => 'ParentProcessId=' + item.child.pid).join(' OR ');
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_Process -Filter "' + filter + '" | Where-Object CommandLine -Match "broker\\.js" | Select-Object -ExpandProperty ProcessId'],
    { windowsHide: true });
    assert.equal(stdout.trim(), String(reg.pid));
  }
  console.log('PASS concurrent CLI starts', starts.map(s => s.child.pid), 'one live broker', reg.pid, reg.brokerInstanceId);
  return reg;
}
async function create(client, label, shell = false) {
  const dir = file(label);
  await fs.mkdir(dir);
  const { ref } = await client.call('secret', { value: label });
  if (shell) {
    return cli('new', '--name', label, '--cwd', dir, '--program', windows ? 'powershell.exe' : '/bin/sh',
      '--env-ref', 'VTB_FIXTURE_LABEL=' + ref, '--', ...(windows ? ['-NoProfile', '-NoLogo'] : []));
  }
  return client.call('create', { name: label, cwd: dir, envRefs: { VTB_FIXTURE_LABEL: ref },
    program: process.execPath, args: [fixture, label] });
}
async function mcpRead(session) {
  mcp = new Client({ name: 'lifetime', version: '1' });
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [cliPath, 'mcp'], cwd, env, stderr: 'pipe' }));
  const result = await mcp.callTool({ name: 'terminal_snapshot', arguments: { session } });
  assert.ok(!result.isError);
  await mcp.close();
  return JSON.parse(result.content[0].text);
}
async function stop(pid) {
  await cli('stop');
  await until(() => gone(pid), 'broker exit');
  for (const name of ['broker.owner', 'broker.json', 'operator.json', 'bridge.sock']) {
    await assert.rejects(fs.lstat(file(name)), { code: 'ENOENT' });
  }
}

async function clientTransport(ping) {
  process.env.VTB_RUNTIME_DIR = runtime;
  const { BridgeClient, JsonPeer, runtimeDirectory } = await import('../src/ipc.js');
  assert.equal(runtimeDirectory, runtime);
  const { runtimeId, brokerInstanceId, pid } = ping;
  const registration = { runtimeId, brokerInstanceId, pid };
  function channel(write) {
    const sent = [];
    const stream = new Duplex({ read() {}, write: write ?? ((chunk, encoding, done) => {
      sent.push(JSON.parse(chunk.toString()));
      done();
    }) });
    const client = new BridgeClient(new JsonPeer(stream), registration);
    const reply = message => stream.push(Buffer.from(JSON.stringify(message) + '\n'));
    return { client, stream, sent, reply };
  }
  const { client, stream, sent, reply } = channel();
  try {
    const circular = {};
    circular.self = circular;
    await assert.rejects(client.request('stop', circular), TypeError);
    assert.equal(client.requests.size, 0);
    await assert.rejects(client.request('stop', {}, 10), { code: 'REQUEST_TIMEOUT' });
    const staleId = sent.at(-1).id;
    const failure = assert.rejects(client.request('stop'), { code: 'SESSIONS_RUNNING' });
    reply({ id: staleId, result: { stopping: true } });
    reply({ id: sent.at(-1).id, error: { code: 'SESSIONS_RUNNING', message: 'Fixture' } });
    await failure;
    const current = client.request('stop');
    reply({ id: sent.at(-1).id, result: { stopping: true } });
    assert.deepEqual(await current, { stopping: true });
    const count = sent.length;
    client.close();
    await assert.rejects(client.request('stop'), { code: 'DISCONNECTED' });
    assert.equal(sent.length, count);
  } finally { stream.destroy(); }

  for (const invalid of [
    { id: 1, result: { stopping: true }, extra: true },
    { id: 1, result: { stopping: true }, error: null },
    { id: 1, result: { stopping: true }, error: { code: 'FIXTURE', message: 'Fixture' } },
    { id: 2, result: { stopping: true } },
    { id: false, result: { stopping: true } },
  ]) {
    const broken = channel();
    const closed = once(broken.client, 'closed');
    const failure = assert.rejects(broken.client.request('stop'), { code: 'STATE_UNKNOWN' });
    broken.reply(invalid);
    await Promise.all([failure, closed]);
  }
  const wrong = channel();
  const stale = assert.rejects(wrong.client.request('ping'), { code: 'STALE_INSTANCE' });
  wrong.reply({ id: 1, result: { ...ping, pid: ping.pid + 1 } });
  await stale;
  const fault = channel(() => { throw Error('Fixture write failure'); });
  await assert.rejects(fault.client.request('stop'), { code: 'STATE_UNKNOWN' });
  console.log('PASS response envelopes, late reply, PID mismatch, write fault, send after close and serialization cleanup');
}

async function delayedStart() {
  if (!windows) return;
  // Test the real detached start path with a broker that takes longer than
  // the old 8 s publication deadline. No delay setting is exposed in VTB.
  const preload = file('delayed-start.mjs');
  const pidFile = file('delayed-start.pid');
  await fs.writeFile(preload, `import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
if (process.argv[2] === '--auto') {
  writeFileSync(new URL('./delayed-start.pid', import.meta.url), String(process.pid), { flag: 'wx', mode: 0o600 });
  await delay(9000);
}
`, { mode: 0o600 });
  const started = performance.now();
  try {
    const result = JSON.parse((await run(['start'], { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href })).stdout);
    assert.ok(performance.now() - started >= 9000);
    assert.equal(result.pid, Number(await fs.readFile(pidFile, 'utf8')));
    assert.equal((await cli('info')).brokerInstanceId, result.brokerInstanceId);
  } finally {
    // Also wait for the fixture child if a regressed launcher reports failure
    // before the delayed broker can publish. Never race its late startup.
    const pid = Number(await fs.readFile(pidFile, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    }));
    if (pid) {
      await until(async () => gone(pid) || (await json('broker.json').catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }))?.pid === pid, 'delayed broker resolution', startupTimeout);
      if (!gone(pid)) await stop(pid);
    }
    await fs.rm(preload, { force: true });
    await fs.rm(pidFile, { force: true });
  }
  console.log('PASS real delayed detached startup beyond 8 s, authenticated and stopped');
}

async function interruptedClaim(old) {
  const marker = file('broker.owner', old.pid + '.' + old.brokerInstanceId);
  const live = file('broker.owner', process.pid + '.' + randomUUID());
  await fs.rename(marker, live);
  try {
    await assert.rejects(run(['start', '--foreground']), error => error.code === 2 && /BROKER_RUNNING/.test(error.stderr));
    assert.equal((await json('broker.json')).pid, old.pid);
  } finally { await fs.rename(live, marker); }
  // A crash in the exact atomic rename-to-cleanup interval leaves the old
  // record under the failed claimant's distinct token. Use a dead fixture PID.
  const fixture = exec(process.execPath, ['-e', ''], { cwd, env, windowsHide: true });
  const claimantPid = fixture.child.pid;
  await fixture;
  await until(() => gone(claimantPid), 'claimant fixture exit');
  assert.notEqual(claimantPid, old.pid);
  await fs.rename(marker, file('broker.owner', claimantPid + '.' + randomUUID()));
}

async function holdOnExitIntegration() {
  await isolated(async ({ peer: mkPeer, hello, env: isoEnv }) => {
    const admin = await mkPeer();
    await admin.call('hello', { ...hello, role: 'control' });
    const waitExited = id => until(async () => {
      const snap = await admin.call('snapshot', { session: id });
      return snap.status === 'exited' ? snap : null;
    }, 'fast session exit ' + id);

    // 1. Fast-exit holdOnExit: 'always' -> honest exited status, real CLI viewer stays open,
    // supports copy mode and explicit dismiss, session stays snapshottable and forgettable.
    const always = await admin.call('create', { name: 'hold-always', holdOnExit: 'always',
      program: process.execPath, args: ['-e', "console.log('HOLD_ALWAYS_OUT')"] });
    const alwaysSnap = await waitExited(always.id);
    assert.equal(alwaysSnap.status, 'exited');
    assert.equal(alwaysSnap.exit.exitCode, 0);
    assert.ok(alwaysSnap.lines.join('\n').includes('HOLD_ALWAYS_OUT'));

    const display = new xterm.Terminal({ cols: 100, rows: 24, allowProposedApi: true });
    let heldViewerEnded = false;
    const heldViewer = startPty({ program: process.execPath, args: [cliPath, 'attach', always.id],
      cols: display.cols, rows: display.rows, cwd, env: isoEnv }, data => display.write(data), () => { heldViewerEnded = true; });
    try {
      const heldPid = await heldViewer.started;
      const rendered = () => {
        const buf = display.buffer.active;
        return Array.from({ length: display.rows }, (_, i) => buf.getLine(buf.baseY + i)?.translateToString(true) ?? '').join('\n');
      };
      await until(() => rendered().includes('HOLD_ALWAYS_OUT') && /Exited \(0\) \d\d:\d\d:\d\d/.test(rendered()) && rendered().includes('Ctrl+] c Copy'),
        'held viewer renders final output and exit status bar');
      // Accidental key does not dismiss; Ctrl+] c enters copy mode without closing.
      await heldViewer.write('x\x1dc');
      await until(() => rendered().includes('Copy | 0 lines back'), 'exited viewer enters copy mode');
      assert.equal(heldViewerEnded, false);
      await heldViewer.write('\x1dl');
      await until(() => !rendered().includes('Copy |'), 'exited viewer leaves copy mode');
      await heldViewer.write('q');
      await until(() => heldViewerEnded && gone(heldPid), 'exited viewer closes on q');
    } finally {
      if (!heldViewerEnded) await heldViewer.close().catch(() => {});
      display.dispose();
    }
    const postDismiss = await admin.call('snapshot', { session: always.id });
    assert.equal(postDismiss.status, 'exited');
    assert.ok(postDismiss.lines.join('\n').includes('HOLD_ALWAYS_OUT'));
    await admin.call('forget', { session: always.id });

    // 2. holdOnExit: 'onError' rejects late open on exit 0, allows late readOnly open on exit 7
    const errZero = await admin.call('create', { name: 'err-zero', holdOnExit: 'onError',
      program: process.execPath, args: ['-e', "console.log('ERR_ZERO')"] });
    const errNonZero = await admin.call('create', { name: 'err-nonzero', holdOnExit: 'onError',
      program: process.execPath, args: ['-e', "console.log('ERR_NONZERO');process.exit(7)"] });
    assert.equal((await waitExited(errZero.id)).exit.exitCode, 0);
    assert.equal((await waitExited(errNonZero.id)).exit.exitCode, 7);
    await admin.denied('SESSION_EXITED', 'open', { session: errZero.id });
    // LOCALAPPDATA is empty so launch fails cleanly without opening a desktop window,
    // proving openView accepted the exited onError session and forced readOnly.
    const lateOpen = await admin.call('open', { session: errNonZero.id });
    assert.equal(lateOpen.readOnly, true);
    assert.equal(lateOpen.state, 'failed');
    assert.ok(['LAUNCH_FAILED', 'UNSUPPORTED_HOST'].includes(lateOpen.reason));
    await admin.call('forget', { session: errZero.id });
    await admin.call('forget', { session: errNonZero.id });

    // 3. Real broker FIFO eviction (VTB_MAX_VIEWS=2): held exited views never starve a live session.
    const ex1 = await admin.call('create', { name: 'fifo-1', holdOnExit: 'always',
      program: process.execPath, args: ['-e', "console.log('FIFO_ONE')"] });
    const ex2 = await admin.call('create', { name: 'fifo-2', holdOnExit: 'always',
      program: process.execPath, args: ['-e', "console.log('FIFO_TWO')"] });
    await waitExited(ex1.id);
    await waitExited(ex2.id);
    const live = await admin.call('create', { name: 'fifo-live',
      program: process.execPath, args: ['-e', "console.log('FIFO_LIVE');setTimeout(()=>{},20000)"] });
    assert.ok((await admin.call('wait', { session: live.id, text: 'FIFO_LIVE' })).matched);
    const p1 = await mkPeer();
    const p2 = await mkPeer();
    const p3 = await mkPeer();
    await p1.call('hello', { ...hello, role: 'observer' });
    await p2.call('hello', { ...hello, role: 'observer' });
    await p3.call('hello', { ...hello, role: 'observer' });
    const a1 = await p1.call('attach', { session: ex1.id, cols: 80, rows: 24 });
    const a2 = await p2.call('attach', { session: ex2.id, cols: 80, rows: 24 });
    assert.equal(a1.frame.status, 'exited');
    assert.equal(a2.frame.status, 'exited');
    // Attaching a live view evicts oldest held exited view (ex1) instead of hitting VIEW_LIMIT.
    const a3 = await p3.call('attach', { session: live.id, cols: 80, rows: 24 });
    assert.equal(a3.frame.status, 'running');
    await p1.call('ping');
    assert.ok(p1.events.some(e => e.event === 'detach'), 'oldest held view detached');
    const items = await admin.call('list');
    const firstItem = items.find(s => s.id === ex1.id);
    assert.equal(firstItem.viewerCount, 0);
    assert.equal(firstItem.views[0].reason, 'HELD_VIEW_LIMIT');
    assert.equal(items.find(s => s.id === ex2.id).viewerCount, 1);
    assert.equal(items.find(s => s.id === live.id).viewerCount, 1);
    // Evicted session remains readable and forgettable.
    assert.ok((await admin.call('snapshot', { session: ex1.id })).lines.join('\n').includes('FIFO_ONE'));
    await admin.call('forget', { session: ex1.id });
    await admin.call('close', { session: live.id });
    await admin.call('forget', { session: live.id });
    await admin.call('forget', { session: ex2.id });
    console.log('PASS broker holdOnExit lifecycle, real exited viewer UX, late open gate, and FIFO eviction');
  }, { VTB_MAX_SESSIONS: '4', VTB_MAX_VIEWS: '2', VTB_RETAIN_SESSIONS: '4', VTB_RETAIN_VIEWS: '2', LOCALAPPDATA: '' });
}

async function delayedClose() {
  // Hold a real local PTY's close submission across the response deadline.
  // This exercises the session state machine separately from the wire tests.
  const terminal = new TerminalSession({ program: process.execPath });
  await terminal.start({ args: ['-e', "console.log('HOLD');setTimeout(()=>{},20000)"],
    cols: 100, rows: 30, cwd: runtime, env });
  const nativeClose = terminal.pty.close;
  let release, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const ended = once(terminal, 'end');
  try {
    assert.ok((await terminal.waitFor({ text: 'HOLD', timeoutMs: 4000 })).matched);
    terminal.pty.close = async () => {
      calls++;
      await gate;
      return nativeClose();
    };
    const replies = await Promise.all([terminal.close(), terminal.close()]);
    assert.equal(calls, 1);
    assert.ok(replies.every(result => result.status === 'closing' && result.pending && !result.exit && !result.exitedAt));
    assert.ok(!gone(terminal.pid));
    assert.throws(() => terminal.ensureRunning(), { code: 'SESSION_CLOSING' });
  } finally {
    release();
    if (terminal.status === 'running') await nativeClose();
    await ended;
    terminal.dispose();
  }
  assert.ok(terminal.status === 'exited' && terminal.exit && gone(terminal.pid));
  console.log('PASS held close request, two pending replies, one native close, confirmed process exit', terminal.pid);
}

async function loseConpty(client, reg, session) {
  // Pin the helper's process handle, then verify both edges of the process
  // tree, the fixture, the executable and this checkout before fault injection.
  assert.equal((await client.call('ping')).brokerInstanceId, reg.brokerInstanceId);
  const script = [
    "$ErrorActionPreference='Stop'",
    '$target = Get-CimInstance Win32_Process -Filter "ProcessId=$env:TEST_PTY"',
    '$helper = Get-Process -Id $target.ParentProcessId',
    '$null = $helper.Handle',
    '$info = Get-CimInstance Win32_Process -Filter "ProcessId=$($helper.Id)"',
    '$target = Get-CimInstance Win32_Process -Filter "ProcessId=$env:TEST_PTY"',
    'if ($target.ParentProcessId -ne $helper.Id -or $target.CommandLine -notmatch "VTB_LOSS_FIXTURE" -or',
    '    $info.ParentProcessId -ne $env:TEST_OWNER -or $info.ExecutablePath -ne $env:TEST_NODE -or',
    '    !$info.CommandLine.Contains($env:TEST_HELPER)) { throw "Unexpected PTY helper" }',
    '$helper.Kill()',
    '$helper.WaitForExit()',
  ].join('\n');
  await exec('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true,
    env: { ...env, TEST_PTY: String(session.pid), TEST_OWNER: String(reg.pid), TEST_NODE: process.execPath,
      TEST_HELPER: path.join(cwd, 'src', 'conpty.js') } });
  const target = { session: session.id };
  const { snapshot } = await client.call('wait', { ...target, text: 'unreachable', timeoutMs: 3000 });
  assert.equal(snapshot.status, 'lost');
  assert.ok(snapshot.lostAt && !snapshot.exitedAt);
  assert.equal(snapshot.exit, null);
  assert.equal(snapshot.remoteTask, 'unknown');
  await client.denied('SESSION_LOST', 'acquire', { ...target, agent: 'test' });
  assert.deepEqual((await client.call('list', { status: 'lost' })).map(s => s.id), [session.id]);
  const saved = file('lost.vt');
  await assert.rejects(run(['output', session.id, '--save', saved, '--follow']), error => {
    assert.equal(JSON.parse(error.stderr).error.code, 'SESSION_LOST');
    assert.equal(JSON.parse(error.stdout).status, 'lost');
    return true;
  });
  assert.match(await fs.readFile(saved, 'utf8'), /VTB_LOSS_FIXTURE/);
  await until(() => gone(session.pid), 'orphan fixture exit');
  console.log('PASS verified helper failure, broker still live, PTY', session.pid, 'lost without fabricated exit');
}

try {
  const offline = await cli('info');
  assert.equal(offline.health.status, 'offline');
  const reg = await race();
  // The live endpoint is unchanged. A stale ID or PID in discovery must
  // fail at hello even for a command that does not request info first.
  for (const altered of [{ brokerInstanceId: randomUUID() }, { pid: process.pid }]) {
    try {
      await fs.writeFile(file('broker.json'), JSON.stringify({ ...reg, ...altered }));
      await rejected('STALE_INSTANCE', ['stop']);
      assert.ok(!gone(reg.pid));
    } finally {
      await fs.writeFile(file('broker.json'), JSON.stringify(reg));
    }
  }
  console.log('PASS stale registration instance and live unrelated PID rejected before stop');
  const admin = await peer('operator.json', true);
  await clientTransport(await admin.call('ping'));
  const a = await create(admin, 'first', true);
  const b = await create(admin, 'second');
  assert.ok(!gone(a.pid) && !gone(b.pid) && a.pid !== b.pid);
  assert.equal(a.sshConnection, 'unknown');
  assert.equal(a.remoteTask, 'unknown');
  assert.ok(Date.parse(a.createdAt) && a.exitedAt === null);
  assert.ok((await admin.call('wait', { session: b.id, text: 'READY second ' + b.pid })).matched);
  await admin.denied('SESSION_LIMIT', 'create', {});
  await admin.denied('SESSIONS_RUNNING', 'stop');
  await admin.denied('SESSION_ACTIVE', 'forget', { session: a.id });
  const v1 = await peer();
  const v2 = await peer();
  const attach = { session: a.id, cols: 90, rows: 22 };
  const one = await v1.call('attach', attach);
  const two = await v2.call('attach', attach);
  assert.ok(one.primary && !two.primary);
  await admin.denied('VIEW_LIMIT', 'attach', attach);
  await v1.call('detach', { viewId: one.viewId });
  const item = (await admin.call('list')).find(s => s.id === a.id);
  assert.equal(item.viewerCount, 1);
  assert.ok(item.views.find(view => view.viewId === two.viewId).primary);
  v2.socket.destroy();
  await until(async () => (await admin.call('list'))[0].viewerCount === 0, 'abrupt viewer departure');
  assert.deepEqual((await admin.call('list'))[0].views.map(view => view.viewId), [two.viewId]);
  console.log('PASS active limits, stop/forget refusal, two attaches, primary succession and bounded detached views');

  const session = a.id;
  const { lease } = await admin.call('acquire', { session, agent: 'lifetime' });
  const command = (windows ? '& ' : '') + '"' + process.execPath + '" "' + fixture + '" first';
  const receipt = await admin.call('input', { session, lease, line: command, observe: { text: 'READY first ' } });
  const programPid = Number(/READY first (\d+)/.exec(receipt.snapshot.lines.join('\n'))?.[1]);
  assert.ok(programPid > 1 && programPid !== a.pid && !gone(programPid));
  // The PTY can color the PID independently of the rest of the line.
  // Match the rendered program row and the reserved status row separately.
  const display = new xterm.Terminal({ cols: 100, rows: 30, allowProposedApi: true });
  let viewerEnded = false;
  viewer = startPty({ program: process.execPath, args: [cliPath, 'attach', session],
    cols: display.cols, rows: display.rows, cwd, env }, data => display.write(data), () => { viewerEnded = true; });
  const viewerPid = await viewer.started;
  assert.equal(a.private, true, 'The environment grant restricts the shell screen');
  await until(() => {
    const buffer = display.buffer.active;
    const rows = Array.from({ length: display.rows }, (_, i) =>
      buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? '');
    return rows.pop().includes('PRIVATE AGENT lifetime') && rows.some(row => row.includes('READY first ' + programPid));
  }, 'real CLI render with restricted disclosure and owner');
  assert.equal((await mcpRead(session)).pid, a.pid);
  await viewer.write('\x1dd');
  await until(() => viewerEnded && gone(viewerPid), 'viewer exit');
  viewer = null;
  display.dispose();
  await until(async () => (await admin.call('list'))[0].viewerCount === 0, 'no remaining views');
  assert.ok(admin.events.some(e => e.transition === 'attached') && admin.events.some(e => e.transition === 'detached'));
  for (const socket of sockets) socket.destroy();
  await fs.writeFile(file('first', 'continue'), '');
  await until(async () => (await fs.readdir(file('first'))).includes('done'), 'unattended child progress');
  assert.equal(await fs.readFile(file('first', 'done'), 'utf8'), String(programPid));
  const screen = await mcpRead(session);
  assert.equal(screen.pid, a.pid);
  assert.ok(screen.lines.join('\n').includes('CONTINUED first ' + programPid));
  assert.equal((await cli('read', session)).pid, a.pid);
  const owner = await peer('operator.json', true);
  const probe = windows ? "Write-Output ('PERSIST_' + $env:VTB_FIXTURE_LABEL + '_' + (Split-Path -Leaf (Get-Location)))"
    : 'echo PERSIST_\${VTB_FIXTURE_LABEL}_\${PWD##*/}';
  const resumed = await owner.call('input', { session, lease, line: probe, observe: { text: 'PERSIST_first_first' } });
  assert.equal(resumed.reason, 'matched');
  assert.ok(!gone(b.pid) && !gone(a.pid));
  console.log('PASS CLI, stdio MCP and actual viewer', viewerPid, 'disconnected, child', programPid, 'progressed, same shell', a.pid, 'cwd/env and peer', b.pid);
  const closed = await owner.call('close', { session });
  assert.ok(!closed.pending && closed.exit && closed.exitedAt && gone(a.pid) && !gone(b.pid));
  assert.deepEqual(await owner.call('close', { session }), closed);
  assert.equal((await owner.call('snapshot', { session })).status, 'exited');
  await owner.denied('SESSIONS_RUNNING', 'stop');
  await owner.call('close', { session: b.id });
  assert.ok(gone(b.pid));
  await owner.denied('SESSION_NOT_FOUND', 'snapshot', { session });
  assert.deepEqual((await owner.call('list')).map(s => s.id), [b.id]);
  await owner.call('forget', { session: b.id });
  assert.deepEqual(owner.events.filter(e => e.sessionId === a.id).map(e => e.transition), ['closing', 'exited', 'forgotten']);
  console.log('PASS targeted close and repeat', closed.exit, 'peer survived, retained final screen, eviction and explicit forget');
  await stop(reg.pid);
  await delayedStart();

  foreground = spawn(process.execPath, [cliPath, 'start', '--foreground'], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let ready = '';
  foreground.stdout.on('data', data => { ready += data; });
  await until(() => ready.trimEnd().endsWith('}'), 'foreground ping', startupTimeout);
  const old = JSON.parse(ready);
  assert.equal(old.pid, foreground.pid);
  assert.equal(old.health.launch, 'foreground');
  assert.notEqual(old.brokerInstanceId, reg.brokerInstanceId);
  assert.equal(old.runtimeId, reg.runtimeId);
  await rejected('BROKER_RUNNING', ['start', '--foreground']);
  const operator = await peer();
  const child = await create(operator, 'crash');
  assert.ok((await operator.call('wait', { session: child.id, text: 'READY crash ' + child.pid })).matched);
  const grant = await operator.call('grant', { role: 'observer', sessions: '*', views: '*', displayName: 'stale', permissions: ['read'] });
  const issued = 'client-' + grant.principalId + '.json';
  const revoked = await json(issued);
  await fs.writeFile(file(foreign), 'unrelated', { mode: 0o600 });
  const disconnect = once(operator.socket, 'close');
  const death = once(foreground, 'exit');
  assert.equal((await cli('info')).brokerInstanceId, old.brokerInstanceId);
  assert.equal((await json('broker.json')).pid, foreground.pid);
  foreground.kill('SIGKILL'); // Only this test's own verified child handle.
  await death;
  await disconnect;
  await until(() => gone(child.pid), 'local PTY after owner crash');
  const unavailable = await cli('info');
  assert.equal(unavailable.health.status, 'unavailable');
  assert.equal(unavailable.health.reason, 'OWNER_EXITED');
  assert.equal(unavailable.health.lastBrokerInstanceId, old.brokerInstanceId);
  assert.equal(unavailable.brokerInstanceId, null);
  await rejected('STALE_INSTANCE', ['start'], { VTB_BROKER_INSTANCE_ID: old.brokerInstanceId });
  assert.equal((await json('broker.json')).brokerInstanceId, old.brokerInstanceId);
  console.log('PASS foreground crash', old.pid, old.brokerInstanceId, 'PTY gone', child.pid, unavailable.health.reason);
  await interruptedClaim(old);
  const replacement = await race();
  assert.notEqual(replacement.brokerInstanceId, old.brokerInstanceId);
  assert.equal((await cli('info')).health.lostBrokerInstanceId, old.brokerInstanceId);
  await assert.rejects(fs.stat(file(issued)), { code: 'ENOENT' });
  assert.equal(await fs.readFile(file(foreign), 'utf8'), 'unrelated');
  await rejected('STALE_INSTANCE', ['list'], { VTB_BROKER_INSTANCE_ID: old.brokerInstanceId });
  const fresh = await peer();
  await fresh.denied('STALE_INSTANCE', 'stop', {}, { brokerInstanceId: old.brokerInstanceId });
  const other = await connect(replacement.endpoint);
  sockets.add(other.socket);
  await other.denied('AUTHENTICATION_FAILED', 'hello', { minProtocol: 3, maxProtocol: 3, ...revoked });
  assert.deepEqual(await fresh.call('list'), []);
  const reused = await fresh.call('create', { name: child.name, program: process.execPath, captureOutput: true,
    args: ['-e', "console.log('VTB_LOSS_FIXTURE');setTimeout(()=>{},7000)"] });
  assert.notEqual(reused.id, child.id);
  await fresh.denied('SESSION_NOT_FOUND', 'close', { session: child.id });
  assert.ok(!gone(reused.pid));
  assert.ok((await fresh.call('wait', { session: reused.id, text: 'VTB_LOSS_FIXTURE' })).matched);
  if (windows) await loseConpty(fresh, replacement, reused);
  else assert.equal((await fresh.call('close', { session: reused.id })).status, 'exited');
  await stop(replacement.pid);
  console.log('PASS interrupted owner claim recovered by one starter, live claimant refused, old guard, credentials and session rejected, unrelated file preserved');
  await rejected('BROKER_START_FAILED', ['start'], { VTB_MAX_SESSIONS: 'bad' });
  assert.match(await fs.readFile(file('broker.log'), 'utf8'), /INVALID_LIMIT/);
  assert.equal((await cli('info')).health.status, 'offline');
  console.log('PASS failed auto-start diagnosed without publishing a broker');
  await delayedClose();
  await holdOnExitIntegration();
} finally {
  for (const socket of sockets) socket.destroy();
  await mcp?.close();
  await viewer?.close().catch(() => {});
  const info = await cli('info');
  if (info.brokerRunning && info.runtimeDirectory === runtime) {
    for (const item of await cli('list', '--status', 'active')) await cli('close', item.id);
    await stop(info.health.pid);
  }
  for (const name of ['broker.log', 'first/continue', 'first/done', 'lost.vt', foreign]) await fs.rm(file(name), { force: true });
  for (const name of ['first', 'second', 'crash']) {
    if ((await fs.readdir(runtime)).includes(name)) await fs.rmdir(file(name));
  }
  await removeEmptyRuntime(runtime);
}
