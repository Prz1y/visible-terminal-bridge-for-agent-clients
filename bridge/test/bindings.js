import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cliPath, cwd, exec, isolated } from './wire.js';

async function waitForExit(pid) {
  for (let i = 0; i < 200; i++) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    await delay(50);
  }
  assert.fail('The isolated broker did not exit');
}

await isolated(async ({ file, env, cli, info, peer }) => {
  const read = async name => JSON.parse(await readFile(name, 'utf8'));
  const credential = id => file('client-' + id + '.json');
  const session = randomUUID(), view = randomUUID();
  const options = ['grant', '--managed', '--name', 'fixture', '--role', 'agent', '--allow', 'read',
    '--allow', 'lease', '--session', session, '--view', view];
  const first = await cli(...options);
  const second = await cli(...options);
  await assert.rejects(cli('grant', '--managed', '--name', 'implicit', '--role', 'agent'),
    error => JSON.parse(error.stderr).error.code === 'INVALID_ARGUMENTS');
  const ordinary = await cli('grant', '--name', 'ordinary', '--role', 'observer');
  assert.equal(ordinary.bindingFile, undefined);
  assert.notEqual(first.bindingFile, second.bindingFile);
  assert.equal(path.dirname(first.bindingFile), env.VTB_RUNTIME_DIR);
  const delegated = { ...env, VTB_CREDENTIAL_FILE: first.bindingFile };
  const run = async (args, extra = {}) => JSON.parse((await exec(process.execPath, [cliPath, ...args],
    { env: { ...delegated, ...extra }, cwd, windowsHide: true, timeout: 20000 })).stdout);
  const denied = (code, args, extra) =>
    assert.rejects(run(args, extra), error => JSON.parse(error.stderr).error.code === code);
  await denied('FORBIDDEN', options);
  await denied('FORBIDDEN', ['stop']);
  await denied('FORBIDDEN', ['relay']);
  await denied('FORBIDDEN', ['list'], { VTB_SSH_HOST: 'unused' });
  await denied('AUTHENTICATION_FAILED', ['list'], { VTB_CREDENTIAL_FILE: credential(first.principalId) });
  await denied('INVALID_BINDING', ['list'], { VTB_CREDENTIAL_FILE: path.join(cwd, path.basename(first.bindingFile)) });
  await denied('RESTRICTED_PROFILE', ['list'], { CODEX_PERMISSION_PROFILE: ':workspace' });
  const binding = await read(first.bindingFile);
  const { token: original } = await read(credential(first.principalId));
  assert.ok(!JSON.stringify([first, binding]).includes(original));
  assert.equal(Object.hasOwn(binding, 'token'), false);
  // Even another managed principal with an identical name and policy must
  // not work through this pointer. Restore the synthetic file before restart.
  try {
    await writeFile(first.bindingFile, JSON.stringify({ ...binding, principalId: second.principalId }));
    await denied('AUTHENTICATION_FAILED', ['info']);
    await writeFile(first.bindingFile, JSON.stringify({ ...binding, policy: { ...binding.policy, role: 'control' } }));
    await denied('INVALID_BINDING', ['info']);
  } finally {
    await writeFile(first.bindingFile, JSON.stringify(binding));
  }

  const mcp = new Client({ name: 'managed-fixture', version: '1' });
  await mcp.connect(new StdioClientTransport({
    command: process.execPath, args: [cliPath, 'mcp', '--allow-write'], cwd, env: delegated, stderr: 'pipe',
  }));
  async function current(instance) {
    const result = await mcp.callTool({ name: 'terminal_info', arguments: {} });
    assert.ok(!result.isError);
    const { access, brokerInstanceId } = JSON.parse(result.content[0].text);
    assert.equal(brokerInstanceId, instance);
    assert.deepEqual(access, { ...binding.policy, principalId: (await read(first.bindingFile)).principalId });
    assert.deepEqual((await run(['info'])).access, access);
    return access.principalId;
  }
  try {
    assert.equal(await current(info.brokerInstanceId), first.principalId);
    await cli('rotate', first.principalId);
    assert.ok((await read(credential(first.principalId))).token !== original);
    assert.equal(await current(info.brokerInstanceId), first.principalId);
    await (await peer()).denied('AUTHENTICATION_FAILED', 'hello', {
      minProtocol: 2, maxProtocol: 2, principalId: first.principalId, token: original,
    });
    await cli('stop');
    await waitForExit(info.health.pid);
    await denied('BROKER_UNAVAILABLE', ['new']);
    const next = await cli('start');
    const nextId = await current(next.brokerInstanceId);
    assert.notEqual(nextId, first.principalId);
    await denied('STALE_INSTANCE', ['info'], { VTB_BROKER_INSTANCE_ID: info.brokerInstanceId });
    await denied('AUTHENTICATION_FAILED', ['list'], { VTB_CREDENTIAL_FILE: credential(ordinary.principalId) });
    const other = (await run(['info'], { VTB_CREDENTIAL_FILE: second.bindingFile })).access;
    assert.notEqual(other.principalId, nextId);
    await cli('revoke', other.principalId);
    const active = await cli('info');
    assert.equal(active.runtimeDirectory, env.VTB_RUNTIME_DIR);
    assert.equal(active.brokerInstanceId, next.brokerInstanceId);
    assert.equal(active.health.pid, next.pid);
    process.kill(next.pid, 'SIGKILL');
    await waitForExit(next.pid);
    const recovered = await cli('start');
    const recoveredId = await current(recovered.brokerInstanceId);
    assert.notEqual(recoveredId, nextId);
    await denied('AUTHENTICATION_FAILED', ['list'], { VTB_CREDENTIAL_FILE: second.bindingFile });
    await cli('revoke', recoveredId);
    await denied('AUTHENTICATION_FAILED', ['list']);
    const refused = await mcp.callTool({ name: 'terminal_list', arguments: {} });
    assert.ok(refused.isError);
    assert.equal(JSON.parse(refused.content[0].text).code, 'AUTHENTICATION_FAILED');
  } finally {
    await mcp.close();
  }
  console.log('PASS private bindings, CLI and persistent MCP, rotation, restart, crash and durable revocation');
});
