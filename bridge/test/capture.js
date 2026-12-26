import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cliPath, cwd, exec, isolated } from './wire.js';

async function cleanLogs(runtime) {
  for (const name of await readdir(runtime)) {
    if (!/^command-[a-f0-9-]{36}-[a-f0-9-]{36}$/.test(name)) continue;
    const dir = path.join(runtime, name);
    for (const file of await readdir(dir)) {
      assert.ok(['ready', 'stdout', 'stderr', 'status.json', 'status.tmp'].includes(file), file);
      await unlink(path.join(dir, file));
    }
    await rmdir(dir);
  }
}

const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
const version = spawnSync(bash, ['--version'], { windowsHide: true, encoding: 'utf8' });
if (!/\bversion [5-9]\./.test(version.stdout)) {
  console.log('SKIP Bash capture requires Bash 5 and tee');
} else await isolated(async ({ env, cli, peer, hello }) => {
  const client = new Client({ name: 'receipt-test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cliPath, 'mcp', '--allow-write', '--compact'], cwd, env }));
  async function call(method, args, error) {
    const response = await client.callTool({ name: 'terminal_' + method, arguments: args });
    const result = JSON.parse(response.content[0].text);
    if (error) {
      assert.equal(result.code, error);
      assert.equal(response.isError, true);
    } else {
      assert.ok(!response.isError, result.code);
    }
    return result;
  }
  try {
    const { id: session } = await cli('new', '--program', bash, '--', '--noprofile', '--norc', '-i');
    const binding = { session, conversationId: randomUUID() };
    const start = await call('acquire', { ...binding, includeSnapshot: true });
    const initial = { ...binding, lease: start.lease, generation: start.control.generation };
    const setup = await call('input', { ...initial, line: "PS1='> '; export VTB_PROBE=hello; printf 'R%s\\n' EADY",
      observe: { text: 'READY', settleQuietMs: 250, timeoutMs: 10000 } });
    assert.equal(setup.reason, 'matched');
    await call('release', { ...binding, lease: start.lease });
    const lease = await call('acquire', binding);
    const base = { ...binding, lease: lease.lease, generation: lease.control.generation, capture: 'bash' };
    const passive = (await call('events', { session })).snapshot;
    await call('input', { ...base, session: 'unresolved', line: 'echo UNSAFE', operationId: randomUUID(),
      expectRevision: passive.revision }, 'INVALID_INPUT');
    await call('input', { ...base, line: 'echo UNSAFE', operationId: randomUUID(), expectRevision: passive.revision }, 'SCREEN_REQUIRED');
    const screen = await call('snapshot', binding);
    assert.ok(!screen.lines.join('').includes('UNSAFE'));
    const action = { ...base, line: "printf 'visible-%s\\n' \"$VTB_PROBE\"; printf 'warning' >&2",
      expectRevision: screen.revision, operationId: randomUUID() };
    const result = await call('input', action);
    assert.equal(result.state, 'completed', JSON.stringify(result));
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, 'visible-hello\n');
    assert.equal(result.stderr, 'warning');
    assert.equal(result.logsComplete, true);
    assert.equal(result.truncated.stderr, false);
    await delay(150);
    const visible = await call('snapshot', binding);
    assert.ok(visible.lines.join('\n').includes('visible-hello'));
    await call('input', { ...action, expectRevision: visible.revision }, 'OPERATION_CONFLICT');
    console.log('PASS guarded MCP capture, exact-once handoff, shared environment and live Bash output');

    const failed = await call('input', { ...base, line: 'set -o pipefail; (exit 7) | true',
      operationId: randomUUID(), expectRevision: visible.revision });
    assert.equal(failed.exitCode, 7, JSON.stringify(failed));
    assert.equal(failed.succeeded, false);
    assert.equal(failed.stderr, '');
    assert.deepEqual(failed.pipeline, [7, 0]);
    await delay(150);
    const long = await call('input', { ...base, operationId: randomUUID(), expectRevision: (await call('snapshot', binding)).revision,
      line: "sleep 0.5; printf '%s' '中文'{1..1500}; printf '%s' '错误'{1..2000} >&2" });
    assert.equal(long.logsComplete, true, JSON.stringify(long));
    for (const [key, word, count] of [['stdout', '中文', 1500], ['stderr', '错误', 2000]]) {
      const source = Array.from({ length: count }, (_, i) => word + (i + 1)).join('');
      assert.equal(long.truncated[key], true);
      assert.ok(Buffer.byteLength(long[key]) <= 2048 && source.endsWith(long[key]) && long[key].length > 0);
      assert.equal(await readFile(path.join(long.logs, key), 'utf8'), source);
    }
    console.log('PASS pipefail, nonzero status, quiet interval, UTF-8 preview boundaries and distinct full logs');

    // A foreground child can return while its descendant still holds the
    // streams. The exit status is confirmed, but collection is incomplete.
    await delay(150);
    const draining = await call('input', { ...base, operationId: randomUUID(),
      expectRevision: (await call('snapshot', binding)).revision,
      line: "bash -c 'sleep 2 & exit 13'", observe: { timeoutMs: 750 } });
    assert.equal(draining.state, 'completed', JSON.stringify(draining));
    assert.equal(draining.exitCode, 13);
    assert.equal(draining.logsComplete, false);
    await delay(2300);
    assert.equal(JSON.parse(await readFile(path.join(draining.logs, 'status.json'), 'utf8')).complete, true);

    const job = await call('input', { ...base, operationId: randomUUID(),
      expectRevision: (await call('snapshot', binding)).revision,
      line: '(sleep 0.4; exit 8) &' });
    assert.equal(job.state, 'unknown', JSON.stringify(job));
    assert.equal(job.exitCode, null);
    assert.equal(job.logsComplete, true);
    await delay(150);
    const waited = await call('input', { ...base, operationId: randomUUID(),
      expectRevision: (await call('snapshot', binding)).revision,
      line: '(exit 9) & wait "$!"' });
    assert.equal(waited.state, 'completed', JSON.stringify(waited));
    assert.equal(waited.exitCode, 9);
    console.log('PASS foreground status before stream drain, unknown unwaited job and explicitly waited job');
    await delay(150);
    const op = randomUUID();
    const revision = (await cli('read', session, '--conversation-id', binding.conversationId)).revision;
    const invocation = exec(process.execPath, [cliPath, '--compact', 'line', session, '--text', 'sleep 1; echo done',
      '--capture', 'bash', '--operation-id', op, '--lease-stdin', '--conversation-id', binding.conversationId,
      '--generation', String(base.generation), '--expect', String(revision), '--timeout', '300'], { cwd, env, windowsHide: true });
    invocation.child.stdin.end(base.lease);
    const unknown = JSON.parse((await invocation).stdout);
    assert.equal(unknown.state, 'unknown');
    assert.equal(unknown.reason, 'timeout');
    assert.equal(unknown.logsComplete, false);
    assert.equal((await call('operation_status', { ...binding, operationId: op })).state, 'submitted');
    await delay(1500);
    const human = await peer();
    await human.call('hello', { ...hello, role: 'human' });
    const { viewId } = await human.call('attach', { session, cols: 100, rows: 30 });
    const takeover = call('input', { ...base, operationId: randomUUID(),
      expectRevision: (await call('snapshot', binding)).revision,
      line: "printf 'CAPTURE_%s\\n' STARTED; sleep 1; printf 'CAPTURE_%s\\n' ENDED" });
    const running = await human.call('wait', { session, text: 'CAPTURE_STARTED' });
    assert.equal(running.matched, true);
    await human.call('human-takeover', { viewId });
    const interrupted = await takeover;
    assert.equal(interrupted.reason, 'handoff');
    assert.equal(interrupted.state, 'unknown');
    for (const key of ['stdout', 'stderr', 'truncated', 'logs', 'cleanupPending', 'snapshot']) {
      assert.equal(interrupted[key], undefined, key);
    }
    await call('input', { ...base, line: 'echo UNSAFE', operationId: randomUUID(), expectRevision: revision }, 'LEASE_REVOKED');
    await call('input', { ...binding, lease: base.lease, generation: base.generation, keys: ['ctrl-c'] }, 'LEASE_REVOKED');
    console.log('PASS CLI timeout preserves submission receipt and human takeover blocks capture and interrupt');
  } finally {
    await client.close();
    await cleanLogs(env.VTB_RUNTIME_DIR);
  }
});
