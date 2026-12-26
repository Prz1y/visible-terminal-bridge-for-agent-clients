// Foreground child and disposable local raw TTY only. No external machines.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { startPty } from '../src/pty.js';
import { cliPath, cwd, exec, isolatedEnvironment, removeEmptyRuntime, waitForExit } from './wire.js';

async function until(check, stage = 'isolated recovery fixture') {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(80);
  }
  assert.fail('Timed out waiting for ' + stage);
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'vtb-survivor-'));
  const original = { ...isolatedEnvironment(root), VTB_RECOVERY_MS: '60000' };
  const run = async (env, ...args) => JSON.parse((await exec(process.execPath, [cliPath, ...args],
    { cwd, env, windowsHide: true, timeout: 20000 })).stdout);
  const cli = (...args) => run(original, ...args);
  const broker = spawn(process.execPath, [cliPath, 'start', '--foreground'], {
    cwd, env: original, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let report = '', startupError;
  broker.stdout.on('data', data => { report += data; });
  // Capture just the CLI or broker error code, never raw stderr.
  broker.stderr.on('data', data => {
    startupError ??= /(?:"code":"|Could not start the local bridge: )([A-Z][A-Z_0-9]+)/.exec(data.toString())?.[1];
  });
  broker.once('error', error => { startupError = error.code ?? 'SPAWN_FAILED'; });
  let viewer, ended = false, kept, old, childEnv, idle, unclaimed, guidedRecord;
  try {
    await until(() => {
      if (startupError || broker.exitCode !== null || broker.signalCode !== null) {
        assert.fail('Foreground broker startup failed: ' + (startupError ?? broker.signalCode ?? broker.exitCode));
      }
      return report.trimEnd().endsWith('}');
    }, 'the initial foreground broker handshake');
    const initial = JSON.parse(report);
    assert.equal(initial.pid, broker.pid);
    assert.equal((await cli('info')).brokerInstanceId, initial.brokerInstanceId);
    const code = [
      "process.stdin.setRawMode(true);let n=0;",
      "process.stdin.on('data',data=>{for(const c of data.toString()){",
      " if(c==='A'||c==='B')console.log('SEEN_'+process.pid+'_'+(++n)+'_'+c);",
      "}});console.log('RUNNING_'+process.pid);",
    ].join('');
    old = await cli('new', '--target', 'initial declaration', '--program', process.execPath, '--', '-e', code);
    assert.ok((await cli('wait', old.id, '--text', 'RUNNING_' + old.pid)).matched);
    idle = await cli('new', '--program', process.execPath, '--', '-e', code);
    assert.ok((await cli('wait', idle.id, '--text', 'RUNNING_' + idle.pid)).matched);
    const first = await cli('acquire', old.id, '--agent', 'previous');
    const write = exec(process.execPath, [cliPath, 'text', old.id, '--lease-stdin', '--text', 'A',
      '--until', 'SEEN_' + old.pid + '_1_A'], { cwd, env: original, windowsHide: true });
    write.child.stdin.end(first.lease);
    assert.equal(JSON.parse((await write).stdout).reason, 'matched');
    const registration = JSON.parse(await readFile(join(root, 'broker.json'), 'utf8'));
    assert.equal(registration.pid, broker.pid);
    assert.equal(registration.brokerInstanceId, initial.brokerInstanceId);
    guidedRecord = join(root, `guided-${initial.brokerInstanceId}-${old.id}.json`);
    await writeFile(guidedRecord, JSON.stringify({ brokerInstanceId: initial.brokerInstanceId, session: old.id, enabled: true }),
      { mode: 0o600, flag: 'wx' });
    const death = once(broker, 'exit');
    broker.kill('SIGKILL');
    await death;

    kept = await until(async () => {
      assert.doesNotThrow(() => process.kill(old.pid, 0), 'The original PTY program was lost with its owner');
      return (await cli('recover')).find(item => item.sourceSession === old.id);
    }, 'a new private broker for the surviving PTY');
    assert.equal(kept.pid, old.pid);
    assert.equal(kept.sourceInstance, initial.brokerInstanceId);
    assert.notEqual(kept.brokerInstanceId, initial.brokerInstanceId);
    assert.notEqual(kept.session, old.id);
    assert.equal(kept.runtimeDirectory, join(root, 'recovery-' + old.id));
    console.log('PASS Windows PTY and process survived owner failure with a new private broker');
    childEnv = { ...isolatedEnvironment(kept.runtimeDirectory), VTB_BROKER_INSTANCE_ID: kept.brokerInstanceId };
    unclaimed = await until(async () => (await cli('recover')).find(item => item.sourceSession === idle.id),
      'the unclaimed sibling PTY');
    assert.equal(unclaimed.pid, idle.pid);
    assert.equal(unclaimed.runtimeDirectory, join(root, 'recovery-' + idle.id));
    assert.notEqual(unclaimed.brokerInstanceId, kept.brokerInstanceId);
    const [entry] = await run(childEnv, 'list');
    assert.equal(entry.control.owner, 'human');
    assert.ok(entry.control.disconnected && entry.private);
    await assert.rejects(run(childEnv, 'read', kept.session), e => JSON.parse(e.stderr).error.code === 'PRIVATE_SESSION');
    await assert.rejects(run(childEnv, 'new'), e => JSON.parse(e.stderr).error.code === 'RECOVERY_ONLY');
    await assert.rejects(run({ ...original, VTB_CREDENTIAL_FILE: join(root, 'missing.json') }, 'recover'),
      e => JSON.parse(e.stderr).error.code === 'FORBIDDEN');

    let display = '';
    viewer = startPty({ program: process.execPath, args: [cliPath, 'recover', old.id],
      cwd, env: original, cols: 100, rows: 22 }, data => { display += data; }, () => { ended = true; });
    await viewer.started;
    await until(() => stripVTControlCharacters(display).includes('PRIVATE YOU'), 'the private operator viewer');
    await viewer.write('B');
    await until(() => stripVTControlCharacters(display).includes('SEEN_' + old.pid + '_2_B'), 'the original in-memory counter');
    await viewer.write('\x1dd');
    await until(() => ended);
    console.log('PASS operator-only recovery of original PID and in-memory counter without replay');

    // Cross both real deadlines. Only the acknowledged attachment cancels expiry.
    const deadline = Math.max(Date.parse(kept.claimBy), Date.parse(unclaimed.claimBy));
    assert.ok(Number.isFinite(deadline) && deadline <= Date.now() + Number(original.VTB_RECOVERY_MS));
    assert.doesNotThrow(() => process.kill(idle.pid, 0));
    await delay(Math.max(0, deadline - Date.now()));
    await waitForExit(idle.pid);
    await until(async () => !(await readdir(unclaimed.runtimeDirectory)).length, 'unclaimed broker shutdown');
    await removeEmptyRuntime(unclaimed.runtimeDirectory);
    const [remaining] = await run(childEnv, 'list');
    assert.equal(remaining.pid, old.pid);
    assert.equal(remaining.createdBy, null, 'a surviving PTY has no verified original creator');
    const [context] = await run(childEnv, 'list', '--creation-context');
    assert.ok(!('creationContext' in context), 'a recovered PTY has no original creation labels');
    assert.equal(remaining.status, 'running');
    console.log('PASS unclaimed PTY expired while the reclaimed PTY survived viewer detach');
  } catch (error) {
    // Preserve the failing assertion even if shutdown also reports leftover state.
    console.error('Recovery fixture failed:', error.code ?? error.name, error.message);
    throw error;
  } finally {
    if (viewer && !ended) await viewer.close().catch(() => {});
    if (childEnv) {
      await run(childEnv, 'close', kept.session);
      await until(async () => !(await readdir(kept.runtimeDirectory)).length);
      await removeEmptyRuntime(kept.runtimeDirectory);
    }
    // Reclaim the dead original owner's registration via the stock operator path.
    if (broker.exitCode === null && broker.signalCode === null) {
      for (const session of [old, idle]) if (session) await cli('close', session.id);
    }
    const replacement = await cli('start');
    if (guidedRecord) await assert.rejects(access(guidedRecord), { code: 'ENOENT' });
    await cli('stop');
    await waitForExit(replacement.pid);
    await until(async () => (await readdir(root)).every(name => name === 'broker.log'));
    await unlink(join(root, 'broker.log'));
    await removeEmptyRuntime(root);
  }
}

if (process.platform === 'win32') await main();
