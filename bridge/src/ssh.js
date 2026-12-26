import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';
import path from 'node:path';
import { BridgeError, requireValue } from './errors.js';
import { BridgeClient, JsonPeer, checkPermissionProfile } from './ipc.js';
import { capabilities, contract, envelope, maxPending, negotiate, protocol, requestId, validateRequest, viewRequestTimeoutMs } from './protocol.js';

// SSH authenticates the host and the caller. Only the remote forced command
// selects a broker grant. A transport hello deliberately carries no VTB token.
const relayHello = contract.hello.params.omit({ principalId: true, token: true });

export function sshOptions(host, config) {
  requireValue(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(host),
    'INVALID_ENDPOINT', 'Select an OpenSSH host alias in VTB_SSH_HOST.');
  requireValue(config === undefined || path.isAbsolute(config),
    'INVALID_ENDPOINT', 'VTB_SSH_CONFIG must be an absolute path.');
  return [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes', '-o', 'ControlPath=none', '-o', 'PermitLocalCommand=no',
    '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2',
    ...(config === undefined ? [] : ['-F', config]),
  ];
}

export function sshArguments(host, config) {
  return ['-T', '-a', '-x', ...sshOptions(host, config), host, 'vt-bridge', 'relay'];
}

function sshError(reason) {
  if (/host key verification failed|identification has changed|no .*host key is known/i.test(reason)) {
    return new BridgeError('SSH_HOST_KEY', 'Verify the SSH host key with the operator.');
  }
  if (/permission denied|authentication failed/i.test(reason)) {
    return new BridgeError('SSH_AUTH_FAILED', 'Check the approved SSH identity and source restrictions.');
  }
  return new BridgeError('SSH_UNAVAILABLE', 'Cannot reach the SSH relay. Check the alias and forced command.');
}

export async function connectSsh(role, lifecycleEvents = false, signal) {
  requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
  checkPermissionProfile();
  const host = process.env.VTB_SSH_HOST;
  const args = sshArguments(host, process.env.VTB_SSH_CONFIG);
  requireValue(role !== 'control', 'FORBIDDEN', 'Remote operator administration is unavailable.');
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^VTB_/i.test(name)) delete env[name];
  const child = spawn('ssh', args, { windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  const client = new BridgeClient(new JsonPeer(stream), null);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-4096); });
  child.on('error', () => stream.destroy());
  child.on('close', () => stream.destroy());
  stream.once('end', () => stream.destroy());
  stream.once('close', () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  const cancel = () => stream.destroy();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
    client.hello = await client.request('hello', {
      minProtocol: protocol, maxProtocol: protocol, role, lifecycleEvents,
      permissionProfile: process.env.CODEX_PERMISSION_PROFILE ?? null,
    }, 16000);
    const { brokerInstanceId, runtimeId, access } = client.hello;
    requireValue(access.role !== 'control' && (!role || access.role === role),
      'FORBIDDEN', 'Unexpected remote role.');
    const pinned = process.env.VTB_BROKER_INSTANCE_ID;
    const runtime = process.env.VTB_SSH_RUNTIME_ID;
    requireValue((pinned === undefined || pinned === brokerInstanceId) &&
      (runtime === undefined || runtime === runtimeId), 'STALE_INSTANCE', 'The selected remote instance changed.');
    client.sshHost = host;
    // No input retry on stream loss. This connection owns its SSH child.
    client.close = () => stream.destroy();
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
    return client;
  } catch (error) {
    stream.destroy();
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
    if (['STATE_UNKNOWN', 'DISCONNECTED', 'REQUEST_TIMEOUT'].includes(error.code)) throw sshError(stderr);
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

export function serveRelay(input, output, connectLocal) {
  checkPermissionProfile();
  requireValue(process.env.VTB_CREDENTIAL_FILE && process.env.VTB_RUNTIME_DIR && process.env.VTB_SSH_HOST === undefined,
    'FORBIDDEN', 'A relay requires a dedicated local grant and runtime.');
  const stream = Duplex.from({ readable: input, writable: output });
  const peer = new JsonPeer(stream);
  const pending = new Set();
  let client;
  let negotiating = false;
  const loginAbort = new AbortController();
  const handshake = setTimeout(() => stream.destroy(), 12000);
  stream.once('end', () => stream.destroy());
  peer.once('closed', () => {
    clearTimeout(handshake);
    loginAbort.abort();
    client?.peer.socket.destroy();
  });

  async function login(message) {
    requireValue(!client && !negotiating, 'ALREADY_AUTHENTICATED', 'Duplicate relay handshake.');
    requireValue(envelope.safeParse(message).success && relayHello.safeParse(message.params).success,
      'INVALID_PARAMS', 'The relay accepts a credential-free hello.');
    negotiate(message.params);
    const { permissionProfile, role, lifecycleEvents } = message.params;
    checkPermissionProfile(permissionProfile);
    requireValue(role !== 'control', 'FORBIDDEN', 'Operator access is local only.');
    negotiating = true;
    let local;
    try {
      // Authenticate the issued role before narrowing it. Reject even an
      // operator credential presented with an observer role request.
      local = await connectLocal(undefined, lifecycleEvents, loginAbort.signal);
      const initial = local.hello;
      requireValue(initial.access.role !== 'control', 'FORBIDDEN', 'A delegated credential is required.');
      if (role && role !== initial.access.role) {
        requireValue(role === 'observer', 'FORBIDDEN', 'The requested role exceeds the grant.');
        local.close();
        local = await connectLocal('observer', lifecycleEvents, loginAbort.signal);
        requireValue(local.hello.access.principalId === initial.access.principalId &&
          local.hello.brokerInstanceId === initial.brokerInstanceId, 'STALE_INSTANCE', 'Remote grant changed.');
      }
      requireValue(!message.brokerInstanceId || message.brokerInstanceId === local.hello.brokerInstanceId,
        'STALE_INSTANCE', 'Remote instance changed.');
      // A relay and its broker may be upgraded separately. Both must
      // support every requested feature before accepting any operation.
      const common = local.hello.capabilities.filter(name => capabilities.includes(name));
      negotiate(message.params, common);
      if (stream.destroyed) return;
      client = local;
      clearTimeout(handshake);
      client.on('event', event => peer.send(event));
      client.once('closed', () => stream.destroy());
      return { ...client.hello, capabilities: common };
    } finally {
      if (local !== client) local?.close();
      negotiating = false;
    }
  }

  peer.on('message', async message => {
    if (!requestId.safeParse(message?.id).success || pending.size >= maxPending || pending.has(message.id)) {
      return stream.destroy();
    }
    const { id, method } = message;
    pending.add(id);
    try {
      let result;
      if (method === 'hello') result = await login(message);
      else {
        requireValue(client, 'AUTHENTICATION_FAILED', 'Complete SSH relay negotiation first.');
        const params = validateRequest(message, client.hello.brokerInstanceId);
        const timeout = params.observe?.timeoutMs ?? params.timeoutMs ?? 15000;
        result = await client.request(method, params, viewRequestTimeoutMs(method, params) ?? Math.min(300000, timeout) + 4000);
      }
      peer.send({ id, result });
    } catch (error) {
      const safe = error instanceof BridgeError ? error : new BridgeError('BRIDGE_ERROR', 'Relay operation failed.');
      peer.send({ id, error: { code: safe.code, message: safe.message } });
    } finally {
      pending.delete(id);
    }
  });
  return peer;
}
