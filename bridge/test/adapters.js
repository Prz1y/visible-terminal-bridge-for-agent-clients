import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { resolveDefaultCwd } from '../src/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cliPath, cwd, exec, isolated } from './wire.js';

assert.equal(resolveDefaultCwd(undefined, {}), undefined);
// A Windows path rooted on the adapter's current drive must be fixed to
// that drive before being sent to a broker with an independent cwd.
assert.equal(resolveDefaultCwd(path.sep, {}), path.resolve(path.sep));
assert.equal(resolveDefaultCwd('/workspace', { VTB_SSH_HOST: 'fixture' }), '/workspace');
assert.equal(resolveDefaultCwd(undefined, { VTB_SSH_HOST: 'fixture', VTB_DEFAULT_CWD: cwd }), undefined);
for (const invalid of ['', '.', cliPath, path.join(cwd, 'unknown-directory')]) {
  assert.throws(() => resolveDefaultCwd(invalid), error => error.code === 'INVALID_ARGUMENTS');
}

await isolated(async ({ cli, info, env }) => {
  const session = (await cli('new', '--name', 'adapter', '--program', process.execPath, '--', 'test/tui-fixture.js')).id;
  assert.ok((await cli('wait', session, '--text', 'BRIDGE_TUI_READY')).matched);

  async function pipe(args, input, environment = env) {
    const child = exec(process.execPath, [cliPath, ...args], { cwd, env: environment, windowsHide: true, timeout: 20000 });
    child.child.stdin.end(input + '\n');
    return JSON.parse((await child).stdout);
  }

  const client = new Client({ name: 'adapter-test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cliPath, 'mcp', '--allow-write', '--agent', 'adapter'], cwd, env,
  }));
  async function tool(method, args = {}, expected) {
    const name = 'terminal_' + method;
    const response = await client.callTool({ name, arguments: args });
    const payload = JSON.parse(response.content[0].text);
    assert.equal(Boolean(response.isError), Boolean(expected), name);
    if (expected) assert.equal(payload.code, expected);
    return payload;
  }
  try {
    const tools = (await client.listTools()).tools;
    const names = new Set(tools.map(t => t.name));
    assert.equal(names.size, tools.length);
    for (const name of ['create', 'input', 'renew', 'events', 'operation_status', 'logs', 'replay', 'secret_status']) {
      assert.ok(names.has('terminal_' + name), name);
    }
    const inputSchema = tools.find(t => t.name === 'terminal_input').inputSchema;
    assert.ok(inputSchema.required.includes('session') && inputSchema.required.includes('lease'));
    assert.equal(inputSchema.properties.lease.format, 'uuid');
    const online = await tool('info');
    assert.equal(online.transport, 'local');
    assert.ok(online.capabilities.features.includes('acquire.conversationId'));
    const [item] = await tool('list');
    assert.equal(item.captureOutput, false);
    assert.equal(item.recoveryMs, 0);
    const creationId = randomUUID();
    const creationContext = { target: 'fixture target', remoteTask: 'fixture task' };
    const created = await tool('create', { name: 'retry', operationId: creationId, program: process.execPath,
      args: ['test/tui-fixture.js'], captureOutput: true, creationContext });
    const repeated = await cli('new', '--name', 'retry', '--operation-id', creationId, '--capture-output',
      '--target', creationContext.target, '--remote-task', creationContext.remoteTask,
      '--program', process.execPath, '--', 'test/tui-fixture.js');
    assert.equal(repeated.id, created.id);
    assert.equal(repeated.pid, created.pid);
    assert.equal((await tool('list')).find(i => i.id === repeated.id).captureOutput, true);
    assert.ok(!('creationContext' in (await tool('list')).find(i => i.id === repeated.id)));
    assert.deepEqual((await tool('list', { creationContext: true })).find(i => i.id === repeated.id).creationContext, creationContext);
    await cli('close', repeated.id);
    await cli('forget', repeated.id);
    const defaultId = randomUUID();
    const bare = await tool('create', { operationId: defaultId, program: process.execPath });
    const same = await cli('new', '--operation-id', defaultId, '--program', process.execPath,
      '--cols', '100', '--rows', '30');
    assert.equal(same.id, bare.id);
    await cli('close', same.id);
    await cli('forget', same.id);
    console.log('PASS shared creation receipt across MCP and CLI and negotiated capture status');
    assert.equal(online.brokerInstanceId, info.brokerInstanceId);
    const { lease, control } = await tool('acquire', { session, ttlMs: 60000 });
    const { generation } = control;
    const renewed = await pipe(['renew', session, '--generation', String(generation), '--lease-stdin'], lease);
    assert.equal(renewed.generation, generation);
    assert.equal((await tool('renew', { session, lease, generation })).generation, generation);

    const { snapshot } = await tool('events', { session });
    assert.ok(snapshot.grid);
    const { reason } = await tool('events', { session, since: snapshot.revision, generation, timeoutMs: 100 });
    assert.equal(reason, 'timeout');
    const operationId = randomUUID();
    const wait = tool('events', { session, since: snapshot.revision, generation, timeoutMs: 8000 });
    const receipt = await pipe(['key', session, '--lease-stdin', '--generation', String(generation),
      '--operation-id', operationId, 'left'], lease);
    assert.equal(receipt.operationId, operationId);
    assert.ok(['event', 'current'].includes((await wait).reason));
    const queried = await tool('operation_status', { session, operationId });
    assert.equal(queried.state, 'submitted');
    assert.deepEqual(await cli('operation-status', session, '--operation-id', operationId), queried);
    await tool('input', { session, operationId, generation, lease, keys: ['tab'] }, 'OPERATION_CONFLICT');
    assert.ok((await tool('wait', { session, text: 'BRIDGE_TUI_LEFT' })).matched);
    const screen = await cli('read', 'adapter', '--structured');
    assert.ok(screen.grid && screen.control.generation === generation);
    console.log('PASS CLI and MCP share lease renewal, structured events, and queryable operation receipts');

    const { ref } = await pipe(['secret', '--stdin', '--env-name', 'VTB_ADAPTER_TEST'], randomUUID());
    assert.equal((await tool('secret_status', { ref })).state, 'available');
    assert.equal((await pipe(['secret-status', '--stdin'], ref)).state, 'available');
    assert.equal((await pipe(['revoke-secret', '--stdin'], ref)).revoked, true);
    assert.equal((await tool('secret_status', { ref })).state, 'revoked');
    const audit = await tool('logs', { session, limit: 1 });
    const replay = await tool('replay', { session, limit: 1 });
    assert.ok(audit.entries.length && replay.entries.length);
    assert.deepEqual((await cli('logs', session, '--limit', '1')).entries, audit.entries);
    assert.deepEqual((await cli('logs', session, '--recording', '--limit', '1')).entries, replay.entries);
    assert.equal((await tool('snapshot', { session })).control.generation, generation);
    await pipe(['release', session, '--lease-stdin'], lease);
    console.log('PASS CLI and MCP authorize secret reference status, audit pages and read-only replay');

    const conversationId = randomUUID(), other = randomUUID();
    const bound = await tool('acquire', { session, conversationId });
    const flag = ['--conversation-id', conversationId];
    await pipe(['renew', session, '--lease-stdin', '--generation', String(bound.control.generation), ...flag],
      bound.lease, { ...env, VTB_CONVERSATION_ID: other });
    const actionId = randomUUID();
    await tool('input', { session, conversationId, lease: bound.lease, keys: ['tab'] }, 'SCREEN_REQUIRED');
    await tool('snapshot', { session, conversationId });
    await pipe(['key', session, '--lease-stdin', '--operation-id', actionId, 'tab'], bound.lease,
      { ...env, VTB_CONVERSATION_ID: conversationId });
    const query = ['operation-status', session, '--operation-id', actionId];
    assert.equal((await cli(...query)).state, 'unknown');
    assert.equal((await cli(...query, '--conversation-id', other)).state, 'unknown');
    assert.equal((await cli(...query, ...flag)).state, 'submitted');
    const status = await tool('operation_status', { session, conversationId, operationId: actionId });
    assert.equal(status.state, 'submitted');
    await pipe(['release', session, '--lease-stdin', ...flag], bound.lease);
    const atomicMcp = await tool('acquire', { session, conversationId, includeSnapshot: true });
    assert.equal(atomicMcp.snapshot.pid, item.pid);
    const mcpObs = await tool('input', {
      session, conversationId, lease: atomicMcp.lease, expectRevision: atomicMcp.snapshot.revision,
      keys: ['left'], observe: { text: 'BRIDGE_TUI_LEFT', settleQuietMs: 120, timeoutMs: 5000 },
    });
    assert.equal(mcpObs.reason, 'matched');
    await pipe(['release', session, '--lease-stdin', ...flag], atomicMcp.lease);
    const atomicCli = await cli('acquire', session, '--agent', 'cli-atomic', '--include-snapshot', '--history', '2', ...flag);
    assert.equal(atomicCli.snapshot.pid, item.pid);
    assert.ok(Array.isArray(atomicCli.snapshot.history));
    const cliObs = await pipe([
      'key', session, '--lease-stdin', '--expect', String(atomicCli.snapshot.revision),
      '--until', 'BRIDGE_TUI_TAB', '--settle-quiet-ms', '120', ...flag, 'tab',
    ], atomicCli.lease);
    assert.equal(cliObs.reason, 'matched');
    await pipe(['release', session, '--lease-stdin', ...flag], atomicCli.lease);
    const log = await tool('logs', { session, limit: 100 });
    assert.ok(log.entries.some(e => e.operationId === actionId && e.conversationTag));
    assert.ok(!JSON.stringify(log).includes(conversationId));
    console.log('PASS conversation-bound MCP and CLI reconnects, explicit flag precedence and scoped receipts');

    const viaEnv = path.join(cwd, 'test');
    const viaFlag = path.join(cwd, 'src');
    for (const [flag, explicit, expected] of [
      [[], undefined, viaEnv], [['--default-cwd', viaFlag], undefined, viaFlag],
      [['--default-cwd', viaFlag], cwd, cwd],
    ]) {
      const otherClient = new Client({ name: 'cwd', version: '1' });
      await otherClient.connect(new StdioClientTransport({
        command: process.execPath, args: [cliPath, 'mcp', '--allow-write', ...flag],
        cwd, env: { ...env, VTB_DEFAULT_CWD: viaEnv },
      }));
      try {
        const target = await realpath(expected);
        const args = ['-e', "console.log(require('fs').realpathSync.native(process.cwd()) === process.argv[1] ? 'CWD_OK' : 'CWD_WRONG'); setInterval(() => {}, 30000)", target];
        const response = await otherClient.callTool({ name: 'terminal_create',
          arguments: { cwd: explicit, program: process.execPath, args } });
        assert.ok(!response.isError, response.content[0].text);
        const { id } = JSON.parse(response.content[0].text);
        assert.ok((await cli('wait', id, '--text', 'CWD_OK')).matched);
        await cli('close', id);
        await cli('forget', id);
      } finally {
        await otherClient.close();
      }
    }
    console.log('PASS explicit cwd overrides MCP flag and inherited default directory');
  } finally {
    await client.close();
  }
}, { VTB_AUDIT: '1', VTB_RECORDING: '1' });
