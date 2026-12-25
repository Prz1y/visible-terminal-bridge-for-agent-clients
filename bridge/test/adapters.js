import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { autoAttachEnv, createAttachTimeoutMs } from '../src/adapter.js';
import { cliPath, cwd, exec, isolated } from './wire.js';

// Unit-test VTB_AUTO_ATTACH parsing semantics and centralized create+attach timeout.
assert.equal(createAttachTimeoutMs, 30000);
assert.equal(autoAttachEnv(undefined), false);
assert.equal(autoAttachEnv(''), false);
assert.equal(autoAttachEnv('0'), false);
assert.equal(autoAttachEnv('false'), false);
assert.equal(autoAttachEnv('FALSE'), false);
assert.equal(autoAttachEnv('1'), true);
assert.equal(autoAttachEnv('true'), true);
assert.equal(autoAttachEnv('TRUE'), true);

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
  } finally {
    await client.close();
  }
}, { VTB_AUDIT: '1', VTB_RECORDING: '1' });

// Auto-attach precedence across MCP (--auto-attach, VTB_AUTO_ATTACH, explicit attach) and CLI (new --attach/--no-attach).
const mockHost = pathToFileURL(path.join(cwd, 'test', 'mock-view-host.mjs')).href;
const viewLog = path.join(os.tmpdir(), `vtb-adapter-views-${randomUUID()}.jsonl`);
try {
  await isolated(async ({ env }) => {
    const runCli = async (args, extraEnv = {}) => {
      const { stdout } = await exec(process.execPath, [cliPath, ...args], {
        cwd, env: { ...env, ...extraEnv }, windowsHide: true, timeout: 20000,
      });
      return JSON.parse(stdout);
    };
    const withMcp = async (mcpArgs, extraEnv, fn) => {
      const mcp = new Client({ name: 'auto-attach-test', version: '1' });
      await mcp.connect(new StdioClientTransport({
        command: process.execPath, args: [cliPath, 'mcp', '--allow-write', ...mcpArgs],
        cwd, env: { ...env, ...extraEnv }, stderr: 'pipe',
      }));
      try {
        const tools = (await mcp.listTools()).tools;
        assert.equal(tools.length, 20);
        const call = async (method, args = {}, expected) => {
          const response = await mcp.callTool({ name: 'terminal_' + method, arguments: args });
          const payload = JSON.parse(response.content[0].text);
          assert.equal(Boolean(response.isError), Boolean(expected), method);
          if (expected) assert.equal(payload.code, expected);
          return payload;
        };
        return await fn(call, tools);
      } finally {
        await mcp.close();
      }
    };

    const fixture = { program: process.execPath, args: ['test/tui-fixture.js'] };

    // 1. Default omitted attach (no flag, no env) returns exact baseline keys and opens no view.
    await withMcp([], {}, async call => {
      const s = await call('create', { ...fixture, name: 'mcp-default' });
      assert.ok(!Object.hasOwn(s, 'view') && !Object.hasOwn(s, 'attachError'));
      await runCli(['close', s.id]);
    });

    // 2. --auto-attach defaults attach to true (even if VTB_AUTO_ATTACH=0); explicit attach: false overrides it.
    await withMcp(['--auto-attach'], { VTB_AUTO_ATTACH: '0' }, async call => {
      const s1 = await call('create', { ...fixture, name: 'mcp-flag-on' });
      assert.equal(s1.view?.state, 'attached');
      assert.equal(s1.view.kind, 'window');
      assert.ok(!Object.hasOwn(s1, 'attachError'));
      // attachOptions without explicit attach uses --auto-attach default (true) and opens a read-only tab.
      const sTab = await call('create', { ...fixture, name: 'mcp-flag-tab',
        attachOptions: { tabOf: s1.view.viewId, readOnly: true } });
      assert.equal(sTab.view?.state, 'attached');
      assert.equal(sTab.view.kind, 'tab');
      assert.equal(sTab.view.readOnly, true);
      assert.equal(sTab.view.windowId, s1.view.windowId);
      // Explicit attach: false overrides --auto-attach and opens no view.
      const sOff = await call('create', { ...fixture, name: 'mcp-flag-override', attach: false });
      assert.ok(!Object.hasOwn(sOff, 'view') && !Object.hasOwn(sOff, 'attachError'));
      for (const id of [sTab.id, sOff.id, s1.id]) await runCli(['close', id]);
    });

    // 3. VTB_AUTO_ATTACH=1 and 'true' default attach to true; explicit attach: false overrides; '0'/'false' ignored.
    for (const truthy of ['1', 'true']) {
      await withMcp([], { VTB_AUTO_ATTACH: truthy }, async call => {
        const s = await call('create', { ...fixture, name: `mcp-env-${truthy}` });
        assert.equal(s.view?.state, 'attached');
        const off = await call('create', { ...fixture, name: `mcp-env-off-${truthy}`, attach: false });
        assert.ok(!Object.hasOwn(off, 'view') && !Object.hasOwn(off, 'attachError'));
        for (const id of [s.id, off.id]) await runCli(['close', id]);
      });
    }
    for (const falsy of ['0', 'false']) {
      await withMcp([], { VTB_AUTO_ATTACH: falsy }, async call => {
        const s = await call('create', { ...fixture, name: `mcp-env-ignore-${falsy}` });
        assert.ok(!Object.hasOwn(s, 'view') && !Object.hasOwn(s, 'attachError'));
        await runCli(['close', s.id]);
      });
    }

    // 4. VTB_AUTO_TAKEOVER=0 is respected on create with attach: true (matching open).
    await withMcp([], { VTB_AUTO_TAKEOVER: '0' }, async call => {
      const s = await call('create', { ...fixture, name: 'mcp-no-takeover', attach: true });
      assert.equal(s.view?.state, 'attached');
      assert.equal(s.view.autoTakeover, false);
      await runCli(['close', s.id]);
    });

    // 5. CLI new --attach / --tab-of / --read-only / --no-attach / VTB_AUTO_ATTACH=1 / VTB_AUTO_TAKEOVER=0.
    const cliWin = await runCli(['new', '--name', 'cli-attach', '--attach', '--program', process.execPath, '--', 'test/tui-fixture.js'],
      { VTB_AUTO_TAKEOVER: '0' });
    assert.equal(cliWin.view?.state, 'attached');
    assert.equal(cliWin.view.autoTakeover, false);
    const cliTab = await runCli(['new', '--name', 'cli-tab', '--attach', '--tab-of', cliWin.view.viewId, '--read-only',
      '--program', process.execPath, '--', 'test/tui-fixture.js']);
    assert.equal(cliTab.view?.state, 'attached');
    assert.equal(cliTab.view.kind, 'tab');
    assert.equal(cliTab.view.readOnly, true);
    assert.equal(cliTab.view.windowId, cliWin.view.windowId);
    const cliEnvOn = await runCli(['new', '--name', 'cli-env-on', '--program', process.execPath, '--', 'test/tui-fixture.js'],
      { VTB_AUTO_ATTACH: '1' });
    assert.equal(cliEnvOn.view?.state, 'attached');
    const cliNoAttach = await runCli(['new', '--name', 'cli-no-attach', '--no-attach', '--program', process.execPath, '--', 'test/tui-fixture.js'],
      { VTB_AUTO_ATTACH: '1' });
    assert.ok(!Object.hasOwn(cliNoAttach, 'view') && !Object.hasOwn(cliNoAttach, 'attachError'));
    await assert.rejects(
      runCli(['new', '--read-only', '--program', process.execPath, '--', 'test/tui-fixture.js']),
      error => JSON.parse(error.stderr).error.code === 'INVALID_ARGUMENTS',
    );
    for (const id of [cliTab.id, cliEnvOn.id, cliNoAttach.id, cliWin.id]) await runCli(['close', id]);
    console.log('PASS MCP --auto-attach, VTB_AUTO_ATTACH, explicit attach: false override, CLI --attach/--tab-of/--read-only and VTB_AUTO_TAKEOVER=0');
  }, { NODE_OPTIONS: '--import=' + mockHost, VTB_TEST_VIEW_MODE: 'attach', VTB_TEST_VIEW_LOG: viewLog });
} finally {
  await fs.rm(viewLog, { force: true });
}
