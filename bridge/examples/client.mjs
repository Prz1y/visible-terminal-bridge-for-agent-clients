// Independent protocol client. Only built-in Node APIs and the public relay
// entry point are used. Run against one deliberately selected delegated grant.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const [command = 'list', session, key] = process.argv.slice(2);
const { VTB_CLI_PATH: cli, VTB_SSH_HOST: host, VTB_SSH_CONFIG: config,
  VTB_BROKER_INSTANCE_ID: pin, CODEX_PERMISSION_PROFILE: profile } = process.env;
function check(condition, message) {
  if (!condition) throw Error(message);
}
function report(value) {
  // Encode strings even for display. Never execute a terminal query or shell
  // instruction supplied by a remote program.
  console.log(JSON.stringify(value).replace(/[\x7f-\x9f]/g, '\ufffd'));
}

function connect() {
  check(profile === undefined || /^:?danger-full-access$/.test(profile), 'RESTRICTED_PROFILE');
  if (host === undefined) {
    check(cli && isAbsolute(cli), 'Set VTB_CLI_PATH to the public CLI entrypoint');
    return spawn(process.execPath, [cli, 'relay'], { windowsHide: true });
  }
  check(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(host), 'Invalid SSH alias');
  check(config === undefined || isAbsolute(config), 'Expected absolute SSH config path');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^VTB_/i.test(k)));
  return spawn('ssh', ['-T', '-a', '-x', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no', '-o', 'ControlPath=none',
    '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
    ...(config ? ['-F', config] : []), host, 'vt-bridge', 'relay'], { env, windowsHide: true });
}

function applySnapshot(base, next) {
  if (!next.incremental) return next;
  check(base && base.revision === next.baseRevision && base.id === next.id, 'Resynchronize from full snapshot');
  const grid = base.grid.slice();
  const lines = base.lines.slice();
  for (const change of next.changes) {
    grid[change.row] = change.cells;
    lines[change.row] = change.text;
  }
  return { ...next, grid, lines };
}

async function run() {
  check(['list', 'screen', 'watch', 'key', 'audit', 'recording'].includes(command),
    'Use list, screen ID, watch ID, key ID KEY, audit ID or recording ID');
  check(command === 'list' || session, 'Use an exact session UUID');
  check(command !== 'key' || (pin && key), 'Pin the broker instance and specify one authorized key');
  const child = connect();
  const ended = once(child, 'close').catch(() => {});
  const timer = setTimeout(() => child.kill(), 35000);
  child.stdin.on('error', () => child.kill());
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let brokerInstanceId = pin;
  let runtimeId;
  let id = 0;
  let sequence = 0;
  async function read() {
    const line = await lines.next();
    check(!line.done, 'Disconnected. Check actual state before another action.');
    const item = JSON.parse(line.value);
    if (item.event) {
      check(item.sequence === ++sequence && item.runtimeId === runtimeId &&
        item.brokerInstanceId === brokerInstanceId && item.sessionId === session, 'Resync required');
    }
    return item;
  }
  async function call(method, params = {}) {
    child.stdin.write(JSON.stringify({ id: ++id, method, params, brokerInstanceId }) + '\n');
    const reply = await read();
    check(reply.id === id, 'Unexpected response ID');
    if (reply.error) throw Error(reply.error.code);
    return reply.result;
  }
  try {
    const hello = await call('hello', { minProtocol: 3, maxProtocol: 3,
      permissionProfile: profile, role: command === 'key' ? 'agent' : 'observer' });
    check(hello.authenticated && hello.protocol === 3 && hello.brokerInstanceId &&
      (!pin || pin === hello.brokerInstanceId), 'Stale or incompatible endpoint');
    ({ brokerInstanceId, runtimeId } = hello);
    check(!process.env.VTB_SSH_RUNTIME_ID || process.env.VTB_SSH_RUNTIME_ID === runtimeId, 'Wrong runtime');
    if (command === 'list') {
      const sessions = await call('list', { status: 'active' });
      report({ runtimeId, brokerInstanceId, sessions: sessions.map(s => ({ id: s.id, name: s.name, status: s.status })) });
    } else if (command === 'key') {
      const { lease, control } = await call('acquire', { session, agent: 'reference', ttlMs: 20000 });
      const operationId = randomUUID();
      report({ session, operationId });
      try {
        const current = await call('snapshot', { session });
        await call('input', { session, lease, operationId, generation: control.generation,
          expectRevision: current.revision, keys: [key] });
        report(await call('operation-status', { session, operationId }));
      } finally {
        if (!child.stdin.destroyed && child.exitCode === null) await call('release', { session, lease });
      }
    } else if (command === 'screen') {
      report(await call('snapshot', { session, structured: true }));
    } else if (command === 'watch') {
      const { subscriptionId, snapshot } = await call('subscribe', { session });
      report({ revision: snapshot.revision, lines: snapshot.lines, cursor: snapshot.cursor });
      for (;;) {
        const event = await read();
        check(event.event === 'screen' && event.subscriptionId === subscriptionId, 'Unexpected subscription');
        if (event.kind === 'privacy' || event.kind === 'forgotten') {
          report({ kind: event.kind });
          break;
        }
        if (!event.snapshot) continue;
        const next = applySnapshot(snapshot, event.snapshot);
        report({ kind: event.kind, revision: next.revision, lines: next.lines, cursor: next.cursor });
        break;
      }
    } else {
      const page = await call('logs', { session, limit: 25, recording: command === 'recording' });
      report(page);
    }
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    const stop = setTimeout(() => child.kill(), 3000);
    await ended;
    clearTimeout(stop);
  }
}

run().catch(error => {
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
});
