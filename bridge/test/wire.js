// Independent JSON-lines client and isolated process fixture. No VTB imports.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const exec = promisify(execFile);
export const cwd = fileURLToPath(new URL('../', import.meta.url));
export const cliPath = path.join(cwd, 'src', 'cli.js');
// Detached startup can legitimately perform two Windows runtime checks,
// each with cold PowerShell initialization, then seal and authenticate.
export const startupTimeout = process.platform === 'win32' ? 120000 : 20000;

// expiresAt is a wall-clock display value. Start after the reply and wait
// a full monotonic TTL, even if a platform timer wakes slightly early.
export async function waitForExpiry({ expiresAt }, ttlMs) {
  assert.ok(Number.isFinite(Date.parse(expiresAt)));
  const deadline = performance.now() + ttlMs;
  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;
    await delay(Math.ceil(remaining));
  }
}

export async function connect(endpoint) {
  const socket = net.createConnection(endpoint);
  await once(socket, 'connect');
  socket.on('error', () => {});
  socket.setTimeout(30000, () => socket.destroy());
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  let next = 0;
  const events = [];
  async function receive() {
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, 'Unexpected disconnect');
      const message = JSON.parse(line.value);
      if (!message.event) return message;
      events.push(message);
    }
  }
  async function request(method, params = {}, extra = {}) {
    const id = ++next;
    socket.write(JSON.stringify({ id, method, params, ...extra }) + '\n');
    const reply = await receive();
    assert.equal(reply.id, id);
    return reply;
  }
  async function call(method, params) {
    const reply = await request(method, params);
    assert.equal(reply.error?.code, undefined, method);
    return reply.result;
  }
  async function denied(code, method, params, extra) {
    assert.equal((await request(method, params, extra)).error?.code, code, method);
  }
  return { socket, events, request, receive, call, denied };
}

export function isolatedEnvironment(runtime) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^VTB_/i.test(key)));
  return { ...env, VTB_RUNTIME_DIR: runtime };
}

// A stop reply precedes shutdown. The owner record can disappear while
// the process still holds broker.log open for stdout and stderr on Windows.
export async function waitForExit(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  for (let i = 0; i < 200; i++) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    await delay(50);
  }
  assert.fail('The isolated broker did not exit');
}

// Windows can briefly report ENOTEMPTY after the last file was unlinked.
// Retry only the empty directory itself. Unexpected files must fail the test.
export async function removeEmptyRuntime(directory) {
  for (let attempt = 0; ; attempt++) {
    try { return await fs.rmdir(directory); }
    catch (error) {
      if (process.platform !== 'win32' || error.code !== 'ENOTEMPTY' || attempt >= 20 ||
          (await fs.readdir(directory)).length) throw error;
      await delay(50);
    }
  }
}

export async function cleanCaptureLogs(runtime) {
  for (const name of await fs.readdir(runtime)) {
    if (!/^command-[a-f0-9-]{36}-[a-f0-9-]{36}$/.test(name)) continue;
    const dir = path.join(runtime, name);
    for (const file of await fs.readdir(dir)) {
      assert.ok(['ready', 'capture.bash', 'stdout', 'stderr', 'status.json', 'status.tmp'].includes(file), file);
      await fs.unlink(path.join(dir, file));
    }
    await fs.rmdir(dir);
  }
}

export async function isolated(test, settings = {}) {
  const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'vtb-wire-'));
  const env = { ...isolatedEnvironment(runtime), ...settings };
  const sockets = [];
  let started = false;
  const file = name => path.join(runtime, name);
  async function cli(...args) {
    const timeout = args[0] === 'start' ? startupTimeout : 20000;
    const { stdout } = await exec(process.execPath, [cliPath, ...args], { cwd, env, windowsHide: true, timeout });
    return JSON.parse(stdout);
  }
  try {
    const offline = await cli('info');
    assert.equal(offline.brokerRunning, false);
    const { pid } = await cli('start');
    started = true;
    const info = await cli('info');
    const registration = JSON.parse(await fs.readFile(file('broker.json'), 'utf8'));
    assert.ok(info.brokerRunning && info.runtimeDirectory === runtime);
    assert.equal(info.runtimeId, offline.runtimeId);
    assert.equal(registration.pid, pid);
    assert.equal(info.brokerInstanceId, registration.brokerInstanceId);
    assert.equal(info.health.pid, pid);
    async function peer() {
      const client = await connect(registration.endpoint);
      sockets.push(client.socket);
      return client;
    }
    const hello = { minProtocol: 3, maxProtocol: 3, role: 'agent', ...JSON.parse(await fs.readFile(file('operator.json'), 'utf8')) };
    await test({ file, env, cli, info, registration, peer, hello });
  } finally {
    for (const socket of sockets) socket.destroy();
    const current = await cli('info');
    if (current.brokerRunning) {
      for (const { id } of await cli('list')) await cli('close', id);
      await cli('stop');
      await waitForExit(current.health.pid);
    }
    const audit = /^audit-[a-f0-9-]{36}-[0-9]+\.jsonl$/;
    const active = name => name !== 'broker.log' && !audit.test(name);
    for (let i = 0; i < 100 && (await fs.readdir(runtime)).some(active); ++i) await delay(50);
    for (const name of (await fs.readdir(runtime)).filter(name => audit.test(name))) await fs.unlink(file(name));
    // A failed prepare can leave an empty directory. Preserve the startup
    // error without relaxing cleanup checks for a broker that did start.
    const files = await fs.readdir(runtime);
    if (started || files.length) assert.deepEqual(files, ['broker.log']);
    await fs.rm(file('broker.log'), { force: true, maxRetries: 5 });
    await removeEmptyRuntime(runtime);
  }
}
