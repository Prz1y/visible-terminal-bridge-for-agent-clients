import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { cliPath, cwd, exec, isolated } from './wire.js';

await isolated(async ({ cli, info, file, env }) => {
  const fixture = await cli('new', '--name', 'reference', '--program', process.execPath, '--', 'test/tui-fixture.js');
  const id = fixture.id;
  assert.ok((await cli('wait', id, '--text', 'BRIDGE_TUI_READY')).matched);
  const principal = await cli('grant', '--name', 'example', '--role', 'agent', '--session', id, '--allow', 'read',
    '--allow', 'lease', '--allow', 'input', '--allow', 'audit', '--allow', 'history', '--allow', 'recording');
  const settings = { cwd, windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
    env: { ...env, VTB_CLI_PATH: cliPath, VTB_BROKER_INSTANCE_ID: info.brokerInstanceId,
      VTB_CREDENTIAL_FILE: file('client-' + principal.principalId + '.json') } };
  const sample = path.join(cwd, 'examples', 'client.mjs');
  const run = async (...args) => {
    const { stdout } = await exec(process.execPath, [sample, ...args], settings);
    return stdout.trim().split('\n').map(line => JSON.parse(line));
  };
  const [inventory] = await run('list');
  assert.equal(inventory.brokerInstanceId, info.brokerInstanceId);
  assert.deepEqual(inventory.sessions.map(s => s.id), [id]);
  const [screen] = await run('screen', id);
  assert.equal(screen.pid, fixture.pid);
  assert.equal(screen.grid.length, screen.size.rows);
  const watcher = execFile(process.execPath, [sample, 'watch', id], settings);
  const done = once(watcher, 'close');
  try {
    const lines = createInterface({ input: watcher.stdout })[Symbol.asyncIterator]();
    const initial = JSON.parse((await lines.next()).value);
    assert.ok(initial.lines.join('').includes('BRIDGE_TUI_READY'));
    const [submitted, result] = await run('key', id, 'left');
    assert.equal(result.operationId, submitted.operationId);
    assert.equal(result.state, 'submitted');
    const update = JSON.parse((await lines.next()).value);
    assert.ok(update.revision > initial.revision);
    assert.ok(update.lines.join('').includes('BRIDGE_TUI_LEFT'));
    assert.equal((await done)[0], 0);
  } finally {
    if (watcher.exitCode === null) watcher.kill();
  }
  console.log('PASS standard-library client discovers, subscribes, applies changes and submits a single key');
  const [audit] = await run('audit', id);
  const [recording] = await run('recording', id);
  assert.ok(audit.entries.length > 0 && recording.entries.length > 0);
  const current = await cli('read', id);
  assert.equal(current.pid, fixture.pid);
  assert.equal(current.control.owner, 'available');
  console.log('PASS independent client reads audit and recording pages without retaining a lease');
}, { VTB_AUDIT: '1', VTB_RECORDING: '1' });
