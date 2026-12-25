// Run the public entry point in a second PTY and inspect its rendered screen.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import xterm from '@xterm/headless';
import { startPty } from '../src/pty.js';
import { cwd, isolated } from './wire.js';

await isolated(async ({ env, peer, hello }) => {
  const admin = await peer();
  await admin.call('hello', { ...hello, role: 'control' });
  const create = (name, extra = {}) => admin.call('create', { name, program: process.execPath, cwd, args: ['-e',
    "process.stdin.setRawMode(true); process.stdin.on('data', d => console.log('INPUT_' + d));" +
    "console.log('READY_' + process.argv[1]);", name], ...extra });
  const a = await create('alpha');
  const b = await create('beta', { target: 'root@10.8.149.176', remoteTask: 'check 20T R67' });
  const session = a.id;
  const { lease } = await admin.call('acquire', { session, agent: 'Writer', ttlMs: 60000 });
  const tty = new xterm.Terminal({ cols: 110, rows: 24, allowProposedApi: true });
  let exit;
  const app = startPty({ program: process.execPath, args: ['src/tui.js'], cols: tty.cols, rows: tty.rows, cwd, env },
    data => tty.write(data), result => { exit = result; });
  await app.started;
  function screen() {
    const buffer = tty.buffer.active;
    return Array.from({ length: tty.rows }, (_, n) => buffer.getLine(buffer.baseY + n)?.translateToString(true)).join('\n');
  }
  async function until(predicate, label) {
    for (let i = 0; i < 400; i++) {
      if (predicate(screen())) return;
      if (exit) break;
      await delay(50);
    }
    assert.fail(label + '\n' + screen());
  }
  const see = text => until(s => s.includes(text), text);
  const list = () => admin.call('list');
  try {
    await see('READY_alpha');
    assert.match(screen(), /alpha +Local operator +\d\d-\d\d \d\d:\d\d +Writer/);
    await admin.call('snapshot', { session });
    await admin.call('input', { session, lease, text: 'A' });
    await see('INPUT_A');
    await app.write('\x1b[B');
    await see('READY_beta');
    assert.ok(!screen().includes('INPUT_A'));
    await app.write('d');
    await see(b.id);
    await see('Target   root@10.8.149.176 (declared)');
    await see('Remote task  check 20T R67');
    await app.write('d');
    await see('READY_beta');
    await app.write('\x1b[A');
    await see('INPUT_A');
    const [first, second] = await list();
    assert.equal(first.viewerCount + second.viewerCount, 0);
    assert.equal(first.control.owner, 'agent');
    assert.deepEqual(first.size, a.size);
    console.log('PASS creator, active writer, live preview, switching without viewers, resize or takeover');

    await app.write('v');
    await see('READ ONLY');
    await app.write('x');
    await see('Nothing sent');
    await app.write('\x1dd');
    await see('Preview');
    assert.equal((await list())[0].control.owner, 'agent');
    await app.write('\r');
    await see('AGENT Writer');
    await app.write('B');
    await see('INPUT_B');
    assert.equal((await list())[0].control.owner, 'human');
    await app.write('\x1dg');
    await see('AVAILABLE');
    await app.write('\x1dd');
    await see('Preview');
    await see('INPUT_B');
    console.log('PASS watch, attach, human takeover, handoff and return');

    const { viewId } = await admin.call('attach', { session, viewerPid: process.pid, cols: 100, rows: 30 });
    await admin.call('view-ready', { viewId });
    await admin.call('human-private', { viewId, active: true });
    await see('Private session');
    assert.ok(!screen().includes('INPUT_B'));
    await app.write('/beta\r');
    await see('READY_beta');
    assert.ok(!screen().includes('alpha'));
    await app.write('k');
    await see('Type yes');
    assert.match(screen().split('\n').at(-1), /Q Quit/);
    await app.write('no\r');
    await see('Cancelled');
    assert.equal((await list())[1].status, 'running');
    await app.write('k');
    await see('Type yes');
    await app.write('yes\r');
    await see('exited');
    assert.equal((await list())[1].status, 'exited');
    await app.write('n');
    await see('New shell name');
    await app.write('gamma\r');
    await see('> gamma');
    const extra = await create('extra');
    await see('4 sessions');
    await app.write('\x1b[B');
    await see('READY_extra');
    await app.write('k');
    await see('Type yes');
    await admin.call('close', { session: extra.id });
    await see('Session gone');
    await until(s => /> extra +[^\n]*exited/.test(s), 'extra exited');
    await admin.call('forget', { session: extra.id });
    await see('> alpha');
    await app.write('yes\r');
    await until(s => s.includes('Preview') && !s.includes('Session gone'), 'prompt dismissed');
    await app.write('d');
    await see(a.id);
    assert.equal((await list())[0].viewerCount, 1, 'only the original private view remains');
    await admin.call('detach', { viewId });
    await see('Human offline');
    console.log('PASS stale confirmation consumes Enter without attaching a different PTY, disconnected owner visible');
    await app.write('q');
    await until(() => exit, 'quit');
    assert.equal(exit.exitCode, 0);
    const remaining = (await list()).filter(s => s.status === 'running');
    assert.deepEqual(remaining.map(s => s.name), ['alpha', 'gamma']);
    assert.equal(remaining[0].pid, a.pid);
    console.log('PASS privacy clears preview, filter, close confirmation, new shell and quit without killing sessions');
  } finally {
    if (!exit) await app.close();
    tty.dispose();
  }
});
