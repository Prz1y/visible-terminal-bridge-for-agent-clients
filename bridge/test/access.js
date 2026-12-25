import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cliPath, cwd, exec, isolated } from './wire.js';

async function adapter(env, write, test) {
  const client = new Client({ name: 'access-test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cliPath, 'mcp', ...(write ? ['--allow-write'] : [])],
    cwd, env, stderr: 'pipe',
  }));
  try {
    await test(async (name, args = {}, error) => {
      const result = await client.callTool({ name: 'terminal_' + name, arguments: args });
      assert.equal(Boolean(result.isError), Boolean(error), name);
      const payload = JSON.parse(result.content[0].text);
      if (error) assert.equal(payload.code, error);
      return payload;
    }, (await client.listTools()).tools.map(tool => tool.name));
  } finally { await client.close(); }
}

await isolated(async ({ file, env, cli, info, registration, peer, hello }) => {
  const evidence = [info, registration];
  const secrets = [hello.token];
  const credentialFile = id => file('client-' + id + '.json');
  async function readCredential(id) {
    const credential = JSON.parse(await fs.readFile(credentialFile(id), 'utf8'));
    secrets.push(credential.token);
    return credential;
  }
  const delegated = id => ({ ...env, VTB_CREDENTIAL_FILE: credentialFile(id) });
  async function run(environment, args, code) {
    try {
      const { stdout, stderr } = await exec(process.execPath, [cliPath, ...args], {
        cwd, env: environment, windowsHide: true, timeout: 15000,
      });
      evidence.push(stdout, stderr);
      assert.ok(!code, 'Expected denial');
      return JSON.parse(stdout);
    } catch (error) {
      if (!code || !error.stderr) throw error;
      evidence.push(error.stdout, error.stderr);
      assert.equal(JSON.parse(error.stderr).error.code, code);
    }
  }
  const authenticate = credential => ({ minProtocol: 3, maxProtocol: 3, ...credential });
  async function login(credential) {
    const c = await peer();
    const reply = await c.call('hello', authenticate(credential));
    evidence.push(reply);
    return { ...c, ...reply.access };
  }
  const admin = await login({ principalId: hello.principalId, token: hello.token });
  assert.equal(admin.role, 'control');
  const fixture = { program: process.execPath, args: ['test/tui-fixture.js'], cwd };
  const first = await admin.call('create', { ...fixture, name: 'allowed' });
  const second = await admin.call('create', { ...fixture, name: 'other' });
  const session = first.id;
  for (const { id, pid } of [first, second]) {
    process.kill(pid, 0);
    assert.ok((await admin.call('wait', { session: id, text: 'BRIDGE_TUI_READY' })).matched);
  }
  const displayName = 'same-name';
  async function issue(role, permissions, sessions = [session], views = []) {
    const grant = await admin.call('grant', { displayName, role, permissions, sessions, views });
    evidence.push(grant);
    return readCredential(grant.principalId);
  }
  const observer = await cli('grant', '--name', displayName, '--role', 'observer', '--session', session);
  const read = await readCredential(observer.principalId);
  const reader = await login(read);
  const monitor = await login({ ...read, lifecycleEvents: true });
  const noRead = await issue('observer', []);
  await (await peer()).denied('FORBIDDEN', 'hello', { ...authenticate(noRead), lifecycleEvents: true });
  const agentPermissions = ['read', 'lease', 'input', 'create', 'close', 'forget', 'secret-use'];
  const a = await issue('agent', agentPermissions);
  const b = await issue('agent', agentPermissions);
  const left = await login(a);
  await left.denied('FORBIDDEN', 'create', { ...fixture, captureOutput: true });
  await admin.denied('PRIVATE_SESSION', 'create', { ...fixture, captureOutput: true, envRefs: { TEST: randomUUID() } });
  const right = await login(b);
  assert.equal(left.displayName, right.displayName);
  assert.notEqual(left.principalId, right.principalId);
  const imposter = await peer();
  await imposter.denied('AUTHENTICATION_FAILED', 'hello', { ...authenticate(a), principalId: b.principalId });
  await imposter.denied('FORBIDDEN', 'hello', { ...authenticate(read), role: 'control', permissionProfile: 'danger-full-access' });
  await imposter.denied('FORBIDDEN', 'hello', { ...authenticate(read), role: 'agent' });
  await imposter.denied('INVALID_PARAMS', 'hello', { ...authenticate(read), displayName: 'Local operator' });
  await imposter.denied('RESTRICTED_PROFILE', 'hello', { ...authenticate(a), permissionProfile: ':workspace' });
  await imposter.denied('AUTHENTICATION_FAILED', 'list');
  await admin.denied('FORBIDDEN', 'grant', { displayName, role: 'observer', permissions: ['input'], sessions: '*', views: '*' });
  console.log('PASS distinct same-name principals, impersonation, role and profile rejection');

  assert.deepEqual((await reader.call('list')).map(s => s.id), [session]);
  assert.equal((await reader.call('ping')).sessions, 1);
  assert.equal((await reader.call('snapshot', { session })).pid, first.pid);
  const lease = (await left.call('acquire', { session, agent: 'untrusted label' })).lease;
  const owner = (await reader.call('snapshot', { session })).control;
  assert.equal(owner.principalId, a.principalId);
  assert.equal(owner.agent, displayName);
  await right.denied('AGENT_CONTROL', 'acquire', { session, agent: displayName });
  await right.denied('AGENT_CONTROL', 'input', { session, lease, text: 'x' });
  await right.denied('AGENT_CONTROL', 'release', { session, lease });
  await right.denied('AGENT_CONTROL', 'close', { session, lease, confirm: true });
  const manual = await admin.call('attach', { session, cols: 91, rows: 26 });
  const { viewId } = manual;
  assert.equal((await reader.call('list'))[0].viewerCount, 0);
  for (const [method, params] of [
    ['snapshot', { session: second.id }], ['snapshot', { session, history: 1 }],
    ['wait', { session: second.id, text: 'x' }], ['acquire', { session, agent: displayName }],
    ['input', { session, lease, keys: ['tab'] }], ['release', { session, lease }], ['create', fixture],
    ['open', { session }], ['focus', { viewId }], ['close-view', { viewId }],
    ['attach', { session, cols: 20, rows: 10 }], ['resize', { viewId, cols: 20, rows: 10 }],
    ['human-input', { viewId, text: 'x' }], ['human-grant', { viewId }], ['human-takeover', { viewId }],
    ['close', { session, confirm: true, lease }], ['forget', { session }], ['secret', { value: 'fixture' }],
    ['revoke', { principalId: a.principalId }], ['rotate', { principalId: a.principalId }],
    ['grant', { displayName, role: 'agent', permissions: [], sessions: '*', views: '*' }], ['stop', {}],
  ]) await reader.denied('FORBIDDEN', method, params);
  await reader.denied('FORBIDDEN', 'logs', { session });
  await reader.denied('FORBIDDEN', 'output', { session });
  await admin.denied('OUTPUT_DISABLED', 'output', { session });
  await left.denied('FORBIDDEN', 'acquire', { session: second.id, agent: displayName });
  assert.equal((await admin.call('snapshot', { session })).control.generation, owner.generation);
  console.log('PASS scoped inventory, screen/history, read-only denials and principal-bound lease');

  const passive = await login(await issue('observer', ['read', 'attach']));
  const watch = await passive.call('attach', { session, cols: 30, rows: 9 });
  assert.ok(!watch.primary);
  assert.equal((await passive.call('list'))[0].views[0].ownerId, passive.principalId);
  await passive.denied('FORBIDDEN', 'human-input', { viewId: watch.viewId, text: 'x' });
  await passive.denied('FORBIDDEN', 'resize', { viewId: watch.viewId, cols: 30, rows: 9 });
  const scoped = await login(await issue('agent', ['read', 'focus', 'close-view', 'open'], [session], [viewId]));
  assert.deepEqual((await scoped.call('list'))[0].views.map(v => v.viewId), [viewId]);
  assert.equal((await scoped.call('focus', { viewId })).reason, 'unsupported-host');
  await scoped.denied('FORBIDDEN', 'focus', { viewId: watch.viewId });
  await scoped.denied('FORBIDDEN', 'open', { session, tabOf: watch.viewId });
  await scoped.denied('FORBIDDEN', 'close-view', { viewId });
  // create({ attach: true }) enforces open permission and tabOf view visibility BEFORE creating any PTY.
  const beforeCount = (await admin.call('list')).length;
  await left.denied('FORBIDDEN', 'create', { ...fixture, name: 'no-open-perm', attach: true });
  assert.equal((await admin.call('list')).length, beforeCount);
  const scopedCreator = await login(await issue('agent', ['read', 'create', 'open'], [session], [viewId]));
  await scopedCreator.denied('FORBIDDEN', 'create', { ...fixture, name: 'disallowed-tab', attach: true, attachOptions: { tabOf: watch.viewId } });
  await scopedCreator.denied('VIEW_NOT_FOUND', 'create', { ...fixture, name: 'missing-tab', attach: true, attachOptions: { tabOf: randomUUID() } });
  assert.equal((await admin.call('list')).length, beforeCount);
  const manager = await login(await issue('agent', ['close-view', 'close-others'], [session], [viewId]));
  assert.equal((await manager.call('close-view', { viewId })).state, 'disconnected');
  await monitor.call('ping');
  assert.deepEqual(monitor.events, [], 'Lifecycle events exposed hidden view IDs');
  const live = await passive.call('snapshot', { session });
  assert.deepEqual(live.size, { cols: 91, rows: 26 });
  assert.equal(live.control.principalId, a.principalId);
  const person = await login(await issue('human', ['read', 'attach', 'human-input']));
  const human = await person.call('attach', { session, cols: 50, rows: 18 });
  assert.ok(!human.primary);
  await person.denied('FORBIDDEN', 'resize', { viewId: human.viewId, cols: 50, rows: 18 });
  await person.call('human-input', { viewId: human.viewId, text: '\t' });
  const closer = await login(await issue('agent', ['close-view', 'close-others'], [session], [human.viewId]));
  await closer.denied('HUMAN_CONTROL', 'close-view', { viewId: human.viewId });
  assert.ok((await reader.call('wait', { session, text: 'BRIDGE_TUI_TAB' })).matched);
  assert.equal((await reader.call('snapshot', { session })).control.principalId, person.principalId);
  await left.denied('LEASE_REVOKED', 'input', { session, lease, text: 'x' });
  await person.call('human-grant', { viewId: human.viewId });
  assert.equal((await closer.call('close-view', { viewId: human.viewId })).state, 'disconnected');
  console.log('PASS hidden views, tab targets, close-others, passive sizing and real human input');

  const envA = delegated(a.principalId);
  const envRead = delegated(read.principalId);
  const docs = (await fs.readFile(path.join(cwd, '..', 'doc', 'bridge', 'PROTOCOL.md'), 'utf8')).replaceAll('\r\n', '\n');
  const example = docs.split('```js\n')[1].split('```')[0];
  const sample = exec(process.execPath, ['--input-type=module', '-'], { cwd, env: envRead, windowsHide: true, timeout: 8000 });
  sample.child.stdin.end(example);
  assert.match((await sample).stdout.trim(), /^\d+$/);
  await run(envRead, ['acquire', session, '--agent', displayName], 'FORBIDDEN');
  await run(envRead, ['close', session], 'FORBIDDEN');
  await run(envRead, ['new', '--program', process.execPath], 'FORBIDDEN');
  await run(envRead, ['start', '--foreground'], 'FORBIDDEN');
  await run(envRead, ['read', 'other'], 'SESSION_NOT_FOUND');
  await run({ ...envA, CODEX_PERMISSION_PROFILE: 'workspace-write' }, ['list'], 'RESTRICTED_PROFILE');
  const mine = { session, conversationId: randomUUID() };
  const other = { session, conversationId: randomUUID() };
  secrets.push(mine.conversationId, other.conversationId);
  await run({ ...envA, VTB_CONVERSATION_ID: 'invalid' }, ['acquire', session, '--agent', displayName], 'INVALID_ARGUMENTS');
  const cliOwner = await run({ ...envA, VTB_CONVERSATION_ID: mine.conversationId }, ['acquire', 'allowed', '--agent', displayName]);
  assert.equal(cliOwner.control.principalId, left.principalId);
  await run(envA, ['acquire', 'allowed', '--agent', displayName], 'AGENT_CONTROL');
  await adapter(envA, false, async (call, tools) => {
    assert.ok(!tools.includes('terminal_acquire'));
    const info = await call('info');
    evidence.push(info);
    assert.equal(info.access.role, 'observer');
    assert.equal(info.access.principalId, left.principalId);
    assert.equal(info.writeEnabled, false);
    assert.equal((await call('list')).length, 1);
  });
  await adapter(envRead, true, call => call('acquire', { session }, 'FORBIDDEN'));
  await adapter({ ...envA, CODEX_PERMISSION_PROFILE: ':workspace' }, true, call => call('list', {}, 'RESTRICTED_PROFILE'));
  await adapter(envA, true, async call => {
    const { lease, control: { generation } } = cliOwner;
    await call('acquire', { session }, 'AGENT_CONTROL');
    await call('acquire', mine, 'AGENT_CONTROL');
    await call('acquire', other, 'AGENT_CONTROL');
    await call('renew', { ...other, lease, generation }, 'AGENT_CONTROL');
    await call('release', { ...other, lease }, 'AGENT_CONTROL');
    await call('close', { ...other, lease, confirm: true }, 'AGENT_CONTROL');
    await call('input', { ...other, lease, keys: ['left'] }, 'AGENT_CONTROL');
    await call('snapshot', other);
    await call('input', { ...mine, lease, keys: ['left'] }, 'SCREEN_REQUIRED');
    await call('snapshot', mine);
    const operationId = randomUUID();
    const result = await call('input', { ...mine, lease, operationId, keys: ['left'], observe: { text: 'BRIDGE_TUI_LEFT' } });
    assert.equal(result.reason, 'matched');
    assert.equal(result.snapshot.pid, first.pid);
    assert.equal((await call('operation_status', { ...other, operationId })).state, 'unknown');
    assert.equal((await call('operation_status', { session, operationId })).state, 'unknown');
    assert.equal((await call('operation_status', { ...mine, operationId })).state, 'submitted');
    await call('release', { ...mine, lease });
    const next = await call('acquire', other);
    assert.notEqual(next.lease, lease);
    await call('release', { ...other, lease: next.lease });
    await call('snapshot', { session: second.id }, 'FORBIDDEN');
  });
  console.log('PASS one delegated grant across CLI and shared stdio MCP, conversation isolation, opt-in and restrictions');

  const strict = await cli('grant', '--name', displayName, '--role', 'agent', '--require-conversation',
    '--session', session, ...agentPermissions.flatMap(p => ['--allow', p]));
  const strictEnv = delegated(strict.principalId);
  const strictId = await readCredential(strict.principalId);
  const raw = await login(strictId);
  assert.equal(raw.requireConversation, true);
  const missing = 'CONVERSATION_REQUIRED';
  await raw.denied(missing, 'acquire', { session, agent: displayName });
  await raw.denied(missing, 'create', fixture);
  await run(strictEnv, ['acquire', session, '--agent', displayName], missing);
  await admin.denied('INVALID_PARAMS', 'grant', { displayName, role: 'observer', permissions: ['read'],
    sessions: [session], views: [], requireConversation: true });
  const launch = randomUUID();
  const extra = await run({ ...strictEnv, VTB_CONVERSATION_ID: mine.conversationId },
    ['new', '--operation-id', launch, '--program', process.execPath, '--', ...fixture.args]);
  await adapter(strictEnv, true, async call => {
    const upper = mine.conversationId.toUpperCase();
    assert.equal((await call('info')).access.requireConversation, true);
    const create = { ...fixture, operationId: launch };
    await call('create', create, missing);
    assert.equal((await call('create', { ...create, conversationId: upper })).id, extra.id);
    await call('create', { ...create, conversationId: other.conversationId }, 'OPERATION_CONFLICT');
    await call('acquire', { session }, missing);
    const { lease, control: { generation } } = await call('acquire', mine);
    const operationId = randomUUID();
    for (const [method, params] of [
      ['snapshot', {}], ['wait', { text: 'ignored' }], ['renew', { lease, generation }],
      ['input', { lease, text: 'X' }], ['operation_status', { operationId }],
      ['release', { lease }], ['close', { lease, confirm: true }],
    ]) await call(method, { session, ...params }, missing);
    await call('snapshot', other);
    await call('input', { ...mine, lease, text: 'X' }, 'SCREEN_REQUIRED');
    await call('snapshot', { session, conversationId: upper });
    await call('input', { ...mine, lease, keys: ['left'], operationId });
    assert.equal((await call('operation_status', { session, conversationId: upper, operationId })).state, 'submitted');
    assert.equal((await call('operation_status', { ...other, operationId })).state, 'unknown');
    // Matching the UUID cannot substitute for an independent grant.
    await right.denied('AGENT_CONTROL', 'input', { ...mine, lease, keys: ['left'] });
    await call('release', { ...mine, lease });
  });
  await admin.call('close', { session: extra.id });
  await admin.call('forget', { session: extra.id });
  await admin.call('revoke', { principalId: strict.principalId });
  console.log('PASS shared grants require a conversation on wire, CLI and MCP, independently of role labels');

  const secret = randomBytes(24).toString('hex');
  secrets.push(secret);
  const { ref } = await admin.call('secret', { value: secret, principalId: a.principalId, name: 'VTB_TEST_SECRET' });
  const observerA = await login({ ...a, role: 'observer' });
  assert.equal((await observerA.call('secret-status', { ref })).state, 'available');
  assert.equal((await left.call('secret-status', { ref })).state, 'available');
  assert.equal((await right.call('secret-status', { ref })).state, 'unknown');
  const program = { program: process.execPath, cwd, args: ['test/env-fixture.js', createHash('sha256').update(secret).digest('hex')],
    envRefs: { VTB_TEST_SECRET: ref }, wsl: process.platform === 'win32' };
  const noRefs = await login(await issue('agent', ['create']));
  await noRefs.denied('FORBIDDEN', 'create', program);
  await right.denied('INVALID_SECRET_REF', 'create', program);
  const child = await left.call('create', program);
  const result = await left.call('wait', { session: child.id, text: 'ENV_OK' });
  assert.ok(result.matched);
  await right.denied('FORBIDDEN', 'snapshot', { session: child.id });
  await left.denied('INVALID_SECRET_REF', 'create', program);
  const exited = await admin.call('close', { session: child.id });
  assert.equal(exited.status, 'exited');
  await left.call('forget', { session: child.id });
  await monitor.call('ping');
  assert.deepEqual(monitor.events, [], 'Lifecycle events exposed another session');
  const running = await left.call('create', fixture);
  const closing = { session: running.id, conversationId: mine.conversationId };
  const { lease: closingLease } = await left.call('acquire', { ...closing, agent: displayName });
  await left.denied('CONFIRM_REQUIRED', 'close', { ...closing, lease: closingLease });
  const close = exec(process.execPath, [cliPath, 'close', running.id, '--confirm', '--stdin', '--conversation-id', closing.conversationId],
    { cwd, env: envA, windowsHide: true, timeout: 15000 });
  close.child.stdin.end(closingLease + '\n');
  assert.equal(JSON.parse((await close).stdout).status, 'exited');
  assert.throws(() => process.kill(running.pid, 0), { code: 'ESRCH' });
  console.log('PASS scoped create, one-use recipient, authorized forget and confirmed CLI close');

  const closed = once(left.socket, 'close');
  left.socket.write(JSON.stringify({ id: 400, method: 'wait', params: { session, text: 'never', timeoutMs: 60000 } }) + '\n');
  await left.call('ping'); // The wait has reached dispatch before rotation.
  await cli('rotate', a.principalId);
  await closed;
  const old = await peer();
  await old.denied('AUTHENTICATION_FAILED', 'hello', authenticate(a));
  const fresh = await readCredential(a.principalId);
  assert.ok(fresh.token !== a.token);
  const rotated = await login(fresh);
  assert.equal(rotated.principalId, a.principalId);
  const revoked = once(rotated.socket, 'close');
  await cli('revoke', a.principalId);
  await revoked;
  await old.denied('AUTHENTICATION_FAILED', 'hello', authenticate(fresh));
  await run(envA, ['list'], 'AUTHENTICATION_FAILED');
  await run(envA, ['new'], 'AUTHENTICATION_FAILED');
  assert.equal((await reader.call('snapshot', { session })).pid, first.pid);
  evidence.push(await reader.call('info'), await reader.call('list'),
    await reader.request('unknown', { token: fresh.token }), await reader.request('snapshot', { session, token: fresh.token }),
    await fs.readFile(file('broker.json'), 'utf8'), await fs.readFile(file('broker.log'), 'utf8'));
  for (const secret of secrets) assert.ok(!JSON.stringify(evidence).includes(secret), 'Private value in diagnostics');
  console.log('PASS rotation, live disconnect, revoked CLI without fallback and disclosure checks');

  // Exercise first-party client error semantics against the same real broker.
  const limited = await issue('observer', ['read']);
  process.env.VTB_RUNTIME_DIR = env.VTB_RUNTIME_DIR;
  process.env.VTB_CREDENTIAL_FILE = credentialFile(limited.principalId);
  const { connectBridge } = await import('../src/ipc.js');
  const waiting = await connectBridge();
  const observation = { session, text: 'never', timeoutMs: 60000 };
  await assert.rejects(waiting.request('wait', observation, 50), { code: 'REQUEST_TIMEOUT' });
  const unknown = assert.rejects(waiting.request('wait', observation), { code: 'STATE_UNKNOWN' });
  await waiting.request('ping');
  await admin.call('revoke', { principalId: limited.principalId });
  await unknown;
  console.log('PASS documented wire example, client deadline and unknown outcome after forced disconnect');

  if (process.platform === 'win32') {
    // Windows process.env is case-insensitive. A copied environment may only have SYSTEMROOT.
    const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const command = async script => exec(ps, ['-NoProfile', '-NonInteractive', '-Command', script],
      { env: envRead, windowsHide: true });
    try {
      await command(String.raw`
      $ErrorActionPreference='Stop'
      $user=[Security.Principal.WindowsIdentity]::GetCurrent().User
      foreach ($item in (Get-Item -LiteralPath $env:VTB_RUNTIME_DIR), (Get-ChildItem -Force -LiteralPath $env:VTB_RUNTIME_DIR)) {
        foreach ($entry in $item) {
          $rules=$entry.GetAccessControl().GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
          if (!$rules.Count -or ($rules | Where-Object { !$_.IdentityReference.Equals($user) })) { throw 'Unexpected access' }
        }
      }
      $pipe=([IO.File]::ReadAllText((Join-Path $env:VTB_RUNTIME_DIR 'broker.json')) | ConvertFrom-Json).endpoint
      $client=[IO.Pipes.NamedPipeClientStream]::new('.', [IO.Path]::GetFileName($pipe), 'InOut')
      try {
        $client.Connect(1500)
        $rules=$client.GetAccessControl().GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
        if ($rules.Count -ne 2 -or !($rules | Where-Object { $_.IdentityReference.Equals($user) -and $_.AccessControlType -eq 'Allow' }) -or
          !($rules | Where-Object { $_.IdentityReference.Value -eq 'S-1-5-2' -and $_.AccessControlType -eq 'Deny' })) { throw 'Unexpected pipe ACEs' }
      } finally { $client.Dispose() }
      $probe=Join-Path $env:VTB_RUNTIME_DIR 'unsafe.json'
      [IO.File]::WriteAllText($probe, '{}')
      $acl=[IO.File]::GetAccessControl($probe)
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'Read','Allow'))
      [IO.File]::SetAccessControl($probe, $acl)
      `);
      await run({ ...env, VTB_CREDENTIAL_FILE: file('unsafe.json') }, ['info'], 'UNSAFE_RUNTIME');
    } finally { await fs.rm(file('unsafe.json'), { force: true }); }
    console.log('PASS actual Windows runtime/file/pipe ACLs and rejection of a nonprivate credential');
  } else {
    assert.ok((await fs.lstat(registration.endpoint)).isSocket());
    for (const name of ['.', ...await fs.readdir(env.VTB_RUNTIME_DIR)]) {
      const stat = await fs.lstat(file(name));
      assert.equal(stat.uid, process.getuid());
      assert.equal(stat.mode & 0o077, 0);
    }
    await fs.chmod(credentialFile(read.principalId), 0o644);
    try { await run(envRead, ['info'], 'UNSAFE_RUNTIME'); }
    finally { await fs.chmod(credentialFile(read.principalId), 0o600); }
    console.log('PASS actual Unix runtime files and socket and rejection of a nonprivate credential');
  }
});
