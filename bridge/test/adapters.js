import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveDefaultCwd } from '../src/mcp.js';
import { cliPath, cwd, exec, isolated } from './wire.js';

// Unit checks for --default-cwd and VTB_DEFAULT_CWD resolution & validation.
{
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vtb-default-cwd-'));
  const otherDir = path.join(tmpDir, 'other');
  const filePath = path.join(tmpDir, 'not-a-dir.txt');
  await fs.mkdir(otherDir);
  await fs.writeFile(filePath, 'x');
  try {
    assert.equal(resolveDefaultCwd(undefined, {}), undefined);
    assert.equal(resolveDefaultCwd(undefined, { VTB_DEFAULT_CWD: '' }), undefined);
    assert.equal(resolveDefaultCwd(undefined, { VTB_DEFAULT_CWD: tmpDir }), path.resolve(tmpDir));
    assert.equal(resolveDefaultCwd(otherDir, { VTB_DEFAULT_CWD: tmpDir }), path.resolve(otherDir));
    assert.equal(resolveDefaultCwd('/remote/project', { VTB_SSH_HOST: 'example' }), '/remote/project');
    assert.throws(() => resolveDefaultCwd('', {}), error => error.code === 'INVALID_ARGUMENTS');
    assert.throws(() => resolveDefaultCwd(path.join(tmpDir, 'missing'), {}), error => error.code === 'INVALID_ARGUMENTS');
    assert.throws(() => resolveDefaultCwd(filePath, {}), error => error.code === 'INVALID_ARGUMENTS');
    assert.throws(() => resolveDefaultCwd(undefined, { VTB_DEFAULT_CWD: path.join(tmpDir, 'missing') }),
      error => error.code === 'INVALID_ARGUMENTS');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
  console.log('PASS resolveDefaultCwd priority and directory validation');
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
    const names = (await client.listTools()).tools.map(t => t.name);
    assert.equal(names.length, 20);
    assert.ok(['renew', 'events', 'operation_status', 'logs', 'replay', 'secret_status']
      .every(name => names.includes('terminal_' + name)));
    const online = await tool('info');
    assert.equal(online.transport, 'local');
    assert.ok(online.capabilities.features.includes('acquire.conversationId'));
    const [item] = await tool('list');
    assert.equal(item.captureOutput, false);
    assert.equal(item.recoveryMs, 0);
    const creationId = randomUUID();
    const created = await tool('create', { name: 'retry', operationId: creationId, program: process.execPath,
      args: ['test/tui-fixture.js'], captureOutput: true });
    const repeated = await cli('new', '--name', 'retry', '--operation-id', creationId, '--capture-output',
      '--program', process.execPath, '--', 'test/tui-fixture.js');
    assert.equal(repeated.id, created.id);
    assert.equal(repeated.pid, created.pid);
    assert.equal((await tool('list')).find(i => i.id === repeated.id).captureOutput, true);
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
    const log = await tool('logs', { session, limit: 100 });
    assert.ok(log.entries.some(e => e.operationId === actionId && e.conversationTag));
    assert.ok(!JSON.stringify(log).includes(conversationId));
    console.log('PASS conversation-bound MCP and CLI reconnects, explicit flag precedence and scoped receipts');

    // Verify --default-cwd and VTB_DEFAULT_CWD end-to-end through stdio MCP.
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vtb-mcp-cwd-'));
    const defaultDir = path.join(tmpRoot, 'default-dir');
    const explicitDir = path.join(tmpRoot, 'explicit-dir');
    const envDir = path.join(tmpRoot, 'env-dir');
    await fs.mkdir(defaultDir);
    await fs.mkdir(explicitDir);
    await fs.mkdir(envDir);
    const norm = async p => (await fs.realpath(p)).toLowerCase();
    try {
      await assert.rejects(
        exec(process.execPath, [cliPath, 'mcp', '--default-cwd', path.join(tmpRoot, 'nope')],
          { cwd, env, windowsHide: true, timeout: 15000 }),
        error => JSON.parse(error.stderr).error.code === 'INVALID_ARGUMENTS',
      );
      const cwdClient = new Client({ name: 'default-cwd-test', version: '1' });
      await cwdClient.connect(new StdioClientTransport({
        command: process.execPath,
        args: [cliPath, 'mcp', '--allow-write', '--agent', 'cwd-agent', '--default-cwd', defaultDir],
        cwd, env: { ...env, VTB_DEFAULT_CWD: envDir },
      }));
      try {
        assert.equal((await cwdClient.listTools()).tools.length, 20);
        const callCwd = async (name, args) => JSON.parse((await cwdClient.callTool({ name, arguments: args })).content[0].text);
        const sDefault = await callCwd('terminal_create', {
          name: 'uses-default-cwd', program: process.execPath,
          args: ['-e', "console.log('CWD_OUT=' + process.cwd()); setTimeout(() => {}, 60000);"],
        });
        const wDefault = await callCwd('terminal_wait', { session: sDefault.id, text: 'CWD_OUT=' });
        assert.equal(wDefault.matched, true);
        const lineDefault = wDefault.snapshot.lines.find(l => l.includes('CWD_OUT='));
        assert.equal(await norm(lineDefault.split('CWD_OUT=')[1].trim()), await norm(defaultDir));
        await cli('close', sDefault.id);
        await cli('forget', sDefault.id);

        const sExplicit = await callCwd('terminal_create', {
          name: 'uses-explicit-cwd', cwd: explicitDir, program: process.execPath,
          args: ['-e', "console.log('CWD_EXP=' + process.cwd()); setTimeout(() => {}, 60000);"],
        });
        const wExplicit = await callCwd('terminal_wait', { session: sExplicit.id, text: 'CWD_EXP=' });
        assert.equal(wExplicit.matched, true);
        const lineExplicit = wExplicit.snapshot.lines.find(l => l.includes('CWD_EXP='));
        assert.equal(await norm(lineExplicit.split('CWD_EXP=')[1].trim()), await norm(explicitDir));
        await cli('close', sExplicit.id);
        await cli('forget', sExplicit.id);
      } finally {
        await cwdClient.close();
      }

      const envClient = new Client({ name: 'env-cwd-test', version: '1' });
      await envClient.connect(new StdioClientTransport({
        command: process.execPath,
        args: [cliPath, 'mcp', '--allow-write', '--agent', 'env-cwd-agent'],
        cwd, env: { ...env, VTB_DEFAULT_CWD: envDir },
      }));
      try {
        const callEnv = async (name, args) => JSON.parse((await envClient.callTool({ name, arguments: args })).content[0].text);
        const sEnv = await callEnv('terminal_create', {
          name: 'uses-env-cwd', program: process.execPath,
          args: ['-e', "console.log('CWD_ENV=' + process.cwd()); setTimeout(() => {}, 60000);"],
        });
        const wEnv = await callEnv('terminal_wait', { session: sEnv.id, text: 'CWD_ENV=' });
        assert.equal(wEnv.matched, true);
        const lineEnv = wEnv.snapshot.lines.find(l => l.includes('CWD_ENV='));
        assert.equal(await norm(lineEnv.split('CWD_ENV=')[1].trim()), await norm(envDir));
        await cli('close', sEnv.id);
        await cli('forget', sEnv.id);
      } finally {
        await envClient.close();
      }
      console.log('PASS MCP --default-cwd, VTB_DEFAULT_CWD, explicit cwd priority and tool count 20');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  } finally {
    await client.close();
  }
}, { VTB_AUDIT: '1', VTB_RECORDING: '1' });
