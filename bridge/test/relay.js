// Local stdio transport tests. The optional SSH fixture tests the same entry
// through OpenSSH. Both use delegated grants and private temporary runtimes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { sshArguments } from '../src/ssh.js';
import { cliPath, cwd, isolated } from './wire.js';

const alias = 'vtb-lab';
for (const name of ['-o', 'a b', alias + ';', '', 'wrong@name']) {
  assert.throws(() => sshArguments(name), { code: 'INVALID_ENDPOINT' });
}
const args = sshArguments(alias);
assert.deepEqual(args.slice(-3), [alias, 'vt-bridge', 'relay']);
assert.ok(['StrictHostKeyChecking=yes', 'BatchMode=yes', 'ClearAllForwardings=yes'].every(v => args.includes(v)));
console.log('PASS pinned SSH options and host alias validation');

await isolated(async ({ env, cli, file, info, registration }) => {
  const children = new Set();
  async function relay(credential, role, guard = registration.brokerInstanceId, expected) {
    const child = spawn(process.execPath, [cliPath, 'relay'], {
      cwd, windowsHide: true, env: { ...env, VTB_CREDENTIAL_FILE: credential },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.add(child);
    const closed = once(child, 'close');
    const deadline = setTimeout(() => child.kill(), 25000);
    closed.then(() => { clearTimeout(deadline); children.delete(child); });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    async function call(method, params = {}, error) {
      child.stdin.write(JSON.stringify({ id: ++id, method, params, brokerInstanceId: guard }) + '\n');
      for (;;) {
        const line = await lines.next();
        assert.ok(!line.done, 'Premature relay disconnect');
        const message = JSON.parse(line.value);
        if (message.event) continue;
        assert.equal(message.id, id);
        assert.equal(message.error?.code, error, method);
        return message.result;
      }
    }
    const hello = await call('hello', { minProtocol: 3, maxProtocol: 3, role }, expected);
    if (!expected) {
      assert.equal(hello.brokerInstanceId, info.brokerInstanceId);
      assert.equal(hello.pid, registration.pid);
      assert.equal(hello.access.role, role);
    }
    return { call, async close() { child.stdin.end(); await closed; } };
  }

  try {
    const fixture = await cli('new', '--name', 'relay', '--program', process.execPath, '--', 'test/tui-fixture.js');
    const session = fixture.id;
    const writer = await cli('grant', '--role', 'agent', '--name', 'writer', '--session', session,
      '--allow', 'read', '--allow', 'lease', '--allow', 'input');
    const credential = file('client-' + writer.principalId + '.json');
    const peer = await relay(credential, 'agent');
    const { lease } = await peer.call('acquire', { session, agent: 'writer' });
    assert.ok((await peer.call('wait', { session, text: 'BRIDGE_TUI_READY' })).matched);
    await peer.call('input', { session, lease, keys: ['left'] });
    await peer.close();

    const resumed = await relay(credential, 'agent');
    const { snapshot } = await resumed.call('wait', { session, text: 'BRIDGE_TUI_LEFT' });
    assert.equal(snapshot.pid, fixture.pid);
    assert.equal(snapshot.control.principalId, writer.principalId);
    await resumed.call('release', { session, lease });
    await resumed.close();
    console.log('PASS relay disconnect and reconnection to the same live PTY and principal');

    const reader = await relay(credential, 'observer');
    await reader.call('acquire', { session, agent: 'reader' }, 'FORBIDDEN');
    await reader.call('snapshot', { session: randomUUID() }, 'FORBIDDEN');
    await reader.close();
    const admin = await relay(file('operator.json'), 'observer', undefined, 'FORBIDDEN');
    await admin.close();
    const stale = await relay(credential, 'agent', randomUUID(), 'STALE_INSTANCE');
    await stale.close();
    await cli('revoke', writer.principalId);
    const revoked = await relay(credential, 'agent', undefined, 'AUTHENTICATION_FAILED');
    await revoked.close();
    console.log('PASS relay rejects stale instances, operator grants, revoked principals and ungranted writes');
  } finally {
    for (const child of children) child.kill();
  }
});
