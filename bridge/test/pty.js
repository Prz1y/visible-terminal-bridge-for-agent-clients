import assert from 'node:assert/strict';
import { constants, existsSync } from 'node:fs';
import { chmod, copyFile, link, realpath, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureDarwinHelper } from '../src/darwin-pty.js';
import { startPty } from '../src/pty.js';
import { userEnvironment } from '../src/secrets.js';
import { cwd, exec, isolated, waitForExit } from './wire.js';

const windows = process.platform === 'win32';
console.log(process.platform, os.release(), process.version, 'node-pty', createRequire(import.meta.url)('node-pty/package.json').version);

function gone(pid) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

async function checkDarwinHelper(file) {
  const root = path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
  const source = path.join(root, 'prebuilds', `darwin-${process.arch}`, 'spawn-helper');
  if (!existsSync(source)) return; // Source installs can remove the prebuilds.
  const copy = file('helper-copy');
  const alias = file('helper-link');
  const mode = async () => (await stat(copy)).mode & 0o7777;
  const denied = name => assert.throws(() => ensureDarwinHelper(name), error =>
    error.code === 'SPAWN_FAILED' && error.message.includes('spawn-helper') && !error.message.includes(name));
  await copyFile(source, copy, constants.COPYFILE_EXCL);
  try {
    await chmod(copy, 0o644);
    for (const makeLink of [symlink, link]) {
      await makeLink(copy, alias);
      try { denied(alias); }
      finally { await unlink(alias); }
      assert.equal(await mode(), 0o644);
    }
    await chmod(copy, 0o664);
    denied(copy);
    assert.equal(await mode(), 0o664);
    for (const original of [0o644, 0o640, 0o600]) {
      await chmod(copy, original);
      ensureDarwinHelper(copy);
      ensureDarwinHelper(copy);
      assert.equal(await mode(), original | 0o100);
    }
    await chmod(copy, 0o600);
    await writeFile(copy, Buffer.alloc((await stat(copy)).size));
    denied(copy);
    assert.equal(await mode(), 0o600);
    console.log('PASS Darwin helper owner execute, repeat use, link and modified file refusal');
  } finally {
    await unlink(copy);
  }
}

// Observe the real private helper through the usual startPty entry point.
// Only this fixture process temporarily intercepts the built-in fork call.
function observedPty(options, onData, onEnd, configure) {
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const fork = childProcess.fork;
  let helper;
  childProcess.fork = (...args) => {
    helper = fork(...args);
    configure?.(helper);
    return helper;
  };
  syncBuiltinESMExports();
  try {
    const pty = startPty(options, onData, onEnd);
    return { pty, helper };
  } finally {
    childProcess.fork = fork;
    syncBuiltinESMExports();
  }
}

async function checkHelperLoss(root, env) {
  const options = { program: process.execPath, args: ['-e', 'setTimeout(() => {}, 15000)'],
    cwd: root, env: userEnvironment(env), cols: 80, rows: 24 };
  const failedStart = observedPty(options, () => {}, () => assert.fail('Unconfirmed startup became a session'), helper => {
    // Lose the startup acknowledgement with a live helper process.
    helper.send = (_message, reply) => {
      queueMicrotask(() => reply(new Error('synthetic IPC failure')));
      return false;
    };
  });
  try {
    await Promise.race([
      assert.rejects(failedStart.pty.started, { code: 'STATE_UNKNOWN' }),
      delay(3000, undefined, { ref: false }).then(() => assert.fail('Startup failure did not settle')),
    ]);
    await waitForExit(failedStart.helper.pid);
  } finally {
    if (failedStart.helper.connected) failedStart.helper.disconnect();
    if (failedStart.helper.exitCode === null && failedStart.helper.signalCode === null) failedStart.helper.kill('SIGKILL');
  }

  let outcome;
  const recovery = { root, session: randomUUID(), brokerInstanceId: randomUUID(),
    ownerPid: process.pid, milliseconds: 30000 };
  const { pty, helper } = observedPty({ ...options, recovery }, () => {}, exit => { outcome = { exit }; });
  let pid;
  try {
    pid = await pty.started;
    // Drop a control send while the helper and owner are still running.
    // Recovery must refuse promotion and complete native handle closure.
    const operations = [];
    helper.send = (message, reply) => {
      operations.push(message.id);
      if (operations.length === 1) queueMicrotask(() => reply(new Error('synthetic IPC failure')));
      return true;
    };
    await Promise.race([
      Promise.all([
        assert.rejects(pty.write('fixture'), { code: 'PTY_WRITE_FAILED' }),
        assert.rejects(pty.resize(90, 30), { code: 'PTY_RESIZE_FAILED' }),
      ]),
      delay(3000, undefined, { ref: false }).then(() => assert.fail('Pending operations did not settle')),
    ]);
    assert.equal(helper.exitCode, null, 'Pending operations waited for process exit');
    assert.equal(operations.length, 2);
    helper.emit('message', { id: operations[1], ok: true }); // A late acknowledgement cannot settle another call.
    await assert.rejects(pty.resize(90, 30), { code: 'PTY_RESIZE_FAILED' });
    assert.equal(operations.length, 2);
    await waitForExit(helper.pid);
    await waitForExit(pid);
    const deadline = Date.now() + 3000;
    while (!outcome && Date.now() < deadline) await delay(20);
    assert.deepEqual(outcome, { exit: null });
    assert.ok(!existsSync(path.join(root, 'recovery-' + recovery.session)));
  } finally {
    if (helper.connected) helper.disconnect();
    helper.stdout.resume();
    if (helper.exitCode === null && helper.signalCode === null) helper.kill('SIGKILL');
  }
  console.log('PASS uncertain startup and IPC send failure, pending operations settle, helper and PTY exit, owner remains live');
}

await isolated(async ({ info, registration, peer, hello, env, file }) => {
  if (process.platform === 'darwin') await checkDarwinHelper(file);
  const manager = await peer();
  await manager.call('hello', { ...hello, role: 'control' });
  const call = manager.call;
  const broker = registration.pid;
  assert.equal((await call('ping')).pid, broker);
  assert.equal(info.capabilities.ptyBackend, windows ? 'conpty' : 'unix');
  console.log('broker', broker, info.runtimeId, info.brokerInstanceId);
  // PowerShell expands short Windows temp paths (RUNNER~1) in Get-Location.
  const runtime = windows ? await realpath(env.VTB_RUNTIME_DIR) : env.VTB_RUNTIME_DIR;
  if (windows) await checkHelperLoss(runtime, env);
  async function wait(session, text) {
    const { matched, snapshot } = await call('wait', { session, text, timeoutMs: 8000 });
    assert.ok(matched, 'Missing ' + text + ' in ' + snapshot.lines.join('\n'));
    return snapshot;
  }
  async function create(options) {
    const { ref } = await call('secret', { value: 'synthetic' });
    return call('create', { cwd: runtime, envRefs: { VTB_TEST_INPUT: ref }, ...options });
  }
  async function drive({ id: session }) {
    const { lease } = await call('acquire', { session, agent: 'pty-test' });
    return params => call('input', { session, lease, ...params });
  }
  const shells = windows ? [
    ['powershell.exe', ['-NoLogo', '-NoProfile'], "Write-Output ('SHELL_' + $PID + '_' + $env:VTB_TEST_INPUT); (Get-Location).Path"],
    ['cmd.exe', ['/d', '/q'], 'echo SHELL_%VTB_TEST_INPUT% & cd'],
  ] : [['/bin/sh', [], 'echo SHELL_$$_$VTB_TEST_INPUT; pwd']];
  for (const [program, args, line] of shells) {
    const shell = await create({ program, args, cols: 200 });
    process.kill(shell.pid, 0);
    const input = await drive(shell);
    await input({ line });
    const marker = program === 'cmd.exe' ? 'SHELL_synthetic' : 'SHELL_' + shell.pid + '_synthetic';
    await wait(shell.id, marker);
    await wait(shell.id, runtime);
    const { snapshot } = await input({ line: 'exit 0', observe: { exit: true } });
    assert.equal(snapshot.status, 'exited');
    assert.equal(snapshot.exit.exitCode, 0);
    gone(shell.pid);
    console.log('PASS interactive', program, shell.pid, 'cwd, env, exit 0');
  }

  const options = { program: process.execPath, args: [path.join(cwd, 'test', 'pty-fixture.js'), 'two words', '', 'last'],
    cols: 90, rows: 25 };
  const a = await create(options);
  const b = await create(options);
  assert.notEqual(a.pid, b.pid);
  for (const { id, pid } of [a, b]) {
    // Show the fixture's own error if it exits before the READY marker.
    assert.equal((await wait(id, 'READY ' + pid + ' 90x25')).buffer, 'alternate');
    process.kill(pid, 0);
  }
  const { viewId } = await call('attach', { session: a.id, cols: 90, rows: 25 });
  await call('resize', { viewId, cols: 112, rows: 32 });
  assert.deepEqual((await wait(a.id, 'READY ' + a.pid + ' 112x32')).size, { cols: 112, rows: 32 });
  await call('detach', { viewId });
  const input = await drive(a);
  await input({ keys: ['left'] });
  await wait(a.id, 'LEFT');
  console.log('PASS native TUI', a.pid, b.pid, 'argv, tty, resize 90x25 -> 112x32, arrow');
  await input({ text: 'f' });
  const deadline = Date.now() + 20000;
  let bytes = 0;
  while (bytes < 2 ** 21) {
    assert.ok(Date.now() < deadline, 'Timed out at ' + bytes + ' bytes');
    const { lines } = await call('snapshot', { session: a.id });
    bytes = Math.max(bytes, ...lines.map(line => Number(/FLOOD (\d+)/.exec(line)?.[1] ?? 0)));
    await delay(20);
  }
  const second = await drive(b);
  await second({ keys: ['left'] });
  await wait(b.id, 'LEFT');
  const { snapshot } = await input({ keys: ['ctrl-c'], observe: { exit: true, timeoutMs: 12000 } });
  assert.equal(snapshot.status, 'exited');
  assert.equal(snapshot.exit.exitCode, 23);
  assert.equal(snapshot.buffer, 'normal');
  const final = snapshot.lines.join('\n');
  assert.ok(Number(/CONTROL (\d+)/.exec(final)?.[1]) >= bytes);
  assert.deepEqual(snapshot.lines.filter(s => s.startsWith('TAIL ')), Array.from({ length: 10 }, (_, n) => 'TAIL ' + n));
  gone(a.pid);
  console.log('PASS high output', bytes, 'bytes observed before Ctrl+C, other PTY responsive, ordered tail, exit 23');
  const c = await create(options);
  await wait(c.id, 'READY ' + c.pid);
  const result = await call('close', { session: c.id });
  assert.ok(!result.pending && result.exit && result.status === 'exited');
  gone(c.pid);
  process.kill(b.pid, 0);
  await second({ keys: ['ctrl-c'], observe: { exit: true } });
  gone(b.pid);
  console.log('PASS targeted close', c.pid, result.exit, 'survivor', b.pid);

  await manager.denied('SPAWN_FAILED', 'create', { program: process.execPath, cwd: file('absent') });
  await manager.denied('INVALID_PROGRAM', 'create', { program: 'invalid\0path' });
  if (windows) await manager.denied('SPAWN_FAILED', 'create', { program: file('absent.exe') });
  const handles = async () => {
    const command = '(Get-Process -Id ' + broker + ').HandleCount; @(Get-CimInstance Win32_Process -Filter "ParentProcessId=' +
      broker + '" | Where-Object CommandLine -Match "conpty\\.js").Count';
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-Command', command], { windowsHide: true });
    const [count, children] = stdout.trim().split(/\s+/).map(Number);
    assert.equal(children, 0);
    return count;
  };
  const before = windows && await handles();
  for (let n = 0; n < 8; n++) {
    const { id, pid } = await call('create', { program: process.execPath, args: ['-e', "console.log('FINAL');process.exitCode=17"] });
    const { snapshot } = await call('wait', { session: id, text: 'unreachable', timeoutMs: 5000 });
    assert.equal(snapshot.exit?.exitCode, 17);
    assert.ok(snapshot.lines.includes('FINAL'));
    gone(pid);
    await call('forget', { session: id });
  }
  if (windows) {
    const after = await handles();
    assert.ok(after <= before + 4, 'Broker handles ' + before + ' -> ' + after);
    console.log('PASS no remaining ConPTY helpers, broker handles', before, '->', after);
  }
  console.log('PASS failed spawns, 8 fast exits with final output, PID disappearance and forget');
});
