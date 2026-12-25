import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cliPath, cwd, exec, isolated } from './wire.js';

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
    const instructions = client.getInstructions();
    assert.ok(typeof instructions === 'string' && instructions.length > 0, 'Expected MCP initialize instructions');
    assert.ok(Buffer.byteLength(instructions, 'utf8') <= 1536,
      `MCP instructions exceeded 1536 bytes: ${Buffer.byteLength(instructions, 'utf8')}`);
    for (const token of ['terminal_list', 'terminal_create', 'terminal_attach', 'terminal_acquire',
      'terminal_snapshot', 'terminal_input', 'terminal_release', 'quietMs', '--compact=lean']) {
      assert.ok(instructions.includes(token), `MCP instructions missing ${token}`);
    }
    const names = (await client.listTools()).tools.map(t => t.name);
    assert.equal(names.length, 20);
    assert.ok(['renew', 'events', 'operation_status', 'logs', 'replay', 'secret_status']
      .every(name => names.includes('terminal_' + name)));
    const [online, concurrentList, concurrentSnap] = await Promise.all([
      tool('info'),
      tool('list'),
      tool('snapshot', { session }),
    ]);
    assert.equal(concurrentList.length, 1);
    assert.equal(concurrentSnap.id, session);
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

    // Verify persistent BridgeClient pool reuse, info capability caching,
    // read-only reconnect-and-retry, and NO automatic retry on mutating RPCs.
    const poolProbe = [
      "import assert from 'node:assert/strict';",
      "import { createBridgePool } from './src/adapter.js';",
      "const session = process.argv[1];",
      "const pool = createBridgePool({ role: 'agent' });",
      "try {",
      "  const [l1, l2, s1] = await Promise.all([pool.invoke('list'), pool.invoke('list'), pool.invoke('snapshot', { session })]);",
      "  assert.equal(l1.length, 1); assert.equal(l2.length, 1); assert.equal(s1.id, session);",
      "  const firstClient = pool.client;",
      "  assert.ok(firstClient, 'Expected pooled BridgeClient');",
      "  let infoCalls = 0;",
      "  const origReq = firstClient.request.bind(firstClient);",
      "  firstClient.request = (method, ...rest) => { if (method === 'info') infoCalls++; return origReq(method, ...rest); };",
      "  for (let i = 0; i < 4; i++) {",
      "    const snap = await pool.invoke('snapshot', { session, since: s1.revision }, { compact: true });",
      "    assert.equal(snap.revision, s1.revision);",
      "  }",
      "  assert.equal(pool.client, firstClient, 'Sequential calls must reuse the same client');",
      "  assert.equal(infoCalls, 1, 'Capabilities info must be cached on the pooled connection');",
      "  const refreshed = await pool.invoke('info');",
      "  assert.equal(refreshed.brokerRunning, true);",
      "  assert.equal(infoCalls, 2, 'Explicit info must refresh live broker info');",
      "  // Simulate a mid-flight broken socket on a read-only call: must reconnect and succeed.",
      "  const listOrig = firstClient.request.bind(firstClient);",
      "  firstClient.request = (method, ...rest) => {",
      "    if (method === 'list') { firstClient.peer.socket.destroy(); }",
      "    return listOrig(method, ...rest);",
      "  };",
      "  const recovered = await pool.invoke('list');",
      "  assert.equal(recovered.length, 1);",
      "  assert.notEqual(pool.client, firstClient, 'Read-only retry must establish a fresh client');",
      "  // CRITICAL SAFETY INVARIANT: mutating methods must NEVER auto-retry on socket break.",
      "  const acquired = await pool.invoke('acquire', { session, agent: 'pool-probe', ttlMs: 30000 });",
      "  const screen = await pool.invoke('snapshot', { session });",
      "  for (const [method, params] of [",
      "    ['input', { session, lease: acquired.lease, generation: acquired.control.generation, expectRevision: screen.revision, keys: ['tab'] }],",
      "    ['acquire', { session, agent: 'pool-probe-2' }],",
      "    ['create', { program: process.execPath }],",
      "    ['release', { session, lease: acquired.lease }],",
      "    ['close', { session, lease: acquired.lease, confirm: true }],",
      "  ]) {",
      "    await pool.invoke('list');",
      "    const current = pool.client;",
      "    let attempts = 0;",
      "    const req = current.request.bind(current);",
      "    current.request = (m, ...rest) => {",
      "      if (m === method) { attempts++; current.peer.socket.destroy(); }",
      "      return req(m, ...rest);",
      "    };",
      "    await assert.rejects(() => pool.invoke(method, params), err => err.code === 'DISCONNECTED' || err.code === 'STATE_UNKNOWN');",
      "    assert.equal(attempts, 1, method + ' must never be retried automatically');",
      "  }",
      "  await pool.invoke('release', { session, lease: acquired.lease });",
      "} finally { pool.close(); }",
    ].join('\n');
    await exec(process.execPath, ['--input-type=module', '-e', poolProbe, session], { cwd, env, windowsHide: true, timeout: 20000 });
    console.log('PASS persistent BridgeClient pool reuse, info caching, read-only retry and mutating no-retry invariant');
  } finally {
    await client.close();
  }
}, { VTB_AUDIT: '1', VTB_RECORDING: '1' });
