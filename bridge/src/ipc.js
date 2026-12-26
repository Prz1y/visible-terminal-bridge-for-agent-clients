import { EventEmitter } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { openSync, closeSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isBindingFile, validateBinding } from './bindings.js';
import { BridgeError, requireValue } from './errors.js';
import { ptyBackend } from './pty.js';
import { protocol, methodNames, maxFrameBytes, uuid, contract, event, failure, requestId, viewRequestTimeoutMs } from './protocol.js';

const windows = process.platform === 'win32';

const defaultDirectory = windows
  ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'VisibleTerminalBridge')
  : path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `visible-terminal-bridge-${process.getuid()}`);

export const runtimeDirectory = path.resolve(process.env.VTB_RUNTIME_DIR || defaultDirectory);
const instance = createHash('sha256').update(windows ? runtimeDirectory.toLowerCase() : runtimeDirectory).digest('hex').slice(0, 24);
export const endpoint = windows ? `\\\\.\\pipe\\visible-terminal-bridge-${instance}` : path.join(runtimeDirectory, 'bridge.sock');
export const registrationPath = path.join(runtimeDirectory, 'broker.json');
const brokerPath = fileURLToPath(new URL('./broker.js', import.meta.url));
export const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));
const { name, version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const implementation = { name, version };

// A stopped instance is still discoverable, without starting a broker for a read.
export function bridgeInfo(brokerInstanceId = null, health = { status: 'offline' }) {
  return {
    ...implementation, protocol, brokerInstanceId, platform: process.platform, nodePath: process.execPath, cliPath,
    runtimeId: instance, runtimeDirectory, brokerRunning: health.status === 'ready', health,
    capabilities: {
      methods: methodNames,
      manualAttach: true, viewerHost: windows ? 'windows-terminal' : null,
      views: windows ? ['window', 'tab'] : [], closeView: true, focus: windows,
      ptyBackend, close: true, listStatus: ['all', 'active', 'exited', 'lost'], forget: true,
      envRefs: true, wsl: windows, observe: ['change', 'text', 'quiet', 'exit', 'delta'],
    },
  };
}

export function checkPermissionProfile(profile = process.env.CODEX_PERMISSION_PROFILE) {
  if (profile !== undefined && profile !== null && String(profile).replace(/^:/, '') !== 'danger-full-access') {
    throw new BridgeError('RESTRICTED_PROFILE', 'The current Codex permission profile does not authorize access to an external terminal session.');
  }
}

export const operatorPath = path.join(runtimeDirectory, 'operator.json');
const helper = fileURLToPath(new URL('./windows-ipc.ps1', import.meta.url));
const exec = promisify(execFile);
const delegated = process.env.VTB_CREDENTIAL_FILE !== undefined;
const managed = delegated && isBindingFile(process.env.VTB_CREDENTIAL_FILE);
const powershellStartupMs = 30000;
const windowsSecurityMs = 6000;
const localConnectMs = 1000;
const localHelloMs = 2000;
// After the launcher's private log preparation, the broker itself still
// prepares the runtime and seals the pipe before it can publish registration.
const brokerPublishWaitMs = 8000 + (windows ? powershellStartupMs + 2 * windowsSecurityMs : 0);
const clientStartupMs = 10000;
const securityMarker = 'VTB_SECURITY_READY';

export function requireLocalOperator() {
  checkPermissionProfile();
  requireValue(!delegated && process.env.VTB_SSH_HOST === undefined,
    'FORBIDDEN', 'Only a local operator can perform this action.');
}

function checkConnectionCancellation(signal) {
  requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
}

async function windowsSecurity(mode, credential, signal) {
  checkConnectionCancellation(signal);
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-File', helper, '-Mode', mode, '-Directory', runtimeDirectory,
    '-PipeName', path.win32.basename(endpoint)];
  if (credential) args.push('-Credential', credential);
  if (mode === 'Check' && managed) args.push('-Binding', process.env.VTB_CREDENTIAL_FILE);
  const startupMs = mode === 'Prepare' ? powershellStartupMs : mode === 'Check' ? clientStartupMs : 0;
  const controller = new AbortController();
  const expire = () => controller.abort();
  signal?.addEventListener('abort', expire, { once: true });
  let phase = startupMs ? 'PowerShell startup' : mode;
  let timer = setTimeout(expire, startupMs || windowsSecurityMs);
  try {
    const command = exec(powershell, args, { windowsHide: true, signal: controller.signal });
    // The marker is one complete line, possibly split across stream chunks.
    // The helper must finish successfully before any access is granted.
    let line = '';
    let markerSeen = false;
    if (startupMs) command.child.stdout?.on('data', function onMarker(data) {
      line += data;
      if (!line.includes('\n') && line.length <= securityMarker.length + 1) return;
      command.child.stdout.off('data', onMarker);
      if (controller.signal.aborted || (line !== securityMarker + '\r\n' && line !== securityMarker + '\n')) return;
      markerSeen = true;
      clearTimeout(timer);
      phase = mode;
      timer = setTimeout(expire, windowsSecurityMs);
    });
    const { stdout } = await command;
    checkConnectionCancellation(signal);
    controller.signal.throwIfAborted();
    if (startupMs && (!markerSeen || stdout.trim() !== securityMarker)) throw new Error('Missing readiness marker');
  } catch (error) {
    checkConnectionCancellation(signal);
    if (controller.signal.aborted) {
      throw new BridgeError('UNSAFE_RUNTIME', `Windows ${phase} timed out. Access denied.`);
    }
    if (mode === 'Check' && error.code === 2) throw new BridgeError('BROKER_UNAVAILABLE', 'The local bridge is not running.');
    throw new BridgeError('UNSAFE_RUNTIME', `Windows ${mode} could not verify private runtime or named pipe access.`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', expire);
  }
}

export async function verifyPath(file, kind, optional = false) {
  const stat = await fs.lstat(file).catch(error => {
    if (optional && error.code === 'ENOENT') return null;
    throw new BridgeError('UNSAFE_RUNTIME', 'Cannot verify a private runtime path.');
  });
  if (!stat) return false;
  const expected = kind === 'directory' ? stat.isDirectory() :
    kind === 'socket' ? stat.isSocket() : stat.isFile() && stat.nlink === 1;
  requireValue(expected && (windows || stat.uid === process.getuid() && (stat.mode & 0o077) === 0),
    'UNSAFE_RUNTIME', 'Expected an owner-private runtime path.');
  return true;
}

export async function prepareRuntimeDirectory(signal) {
  requireLocalOperator();
  checkConnectionCancellation(signal);
  await fs.mkdir(runtimeDirectory, { recursive: true, mode: 0o700 });
  await verifyPath(runtimeDirectory, 'directory');
  for (const file of [registrationPath, operatorPath, path.join(runtimeDirectory, 'broker.log')]) {
    await verifyPath(file, 'file', true);
  }
  if (windows) await windowsSecurity('Prepare', operatorPath, signal);
  checkConnectionCancellation(signal);
}

export async function secureEndpoint() {
  if (windows) return windowsSecurity('SealPipe');
  await fs.chmod(endpoint, 0o600);
  await verifyPath(endpoint, 'socket');
}

// No caller-supplied destination. Credentials are published only inside the private directory.
export function publishPrivate(file, value) {
  const temporary = path.join(runtimeDirectory, path.basename(file) + '.' + randomBytes(8).toString('hex') + '.tmp');
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  try { renameSync(temporary, file); }
  catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export async function readJSON(file, optional = false) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) {
    if (optional && error.code === 'ENOENT') return undefined;
    throw new BridgeError('INVALID_REGISTRATION', 'Invalid private bridge file.');
  }
}

export function processGone(pid) {
  // Signal 0 only. PID reuse, permission denial and indeterminate state all
  // prevent reclamation. Never signal a recorded PID to make room.
  try { process.kill(pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

export async function readRegistration() {
  if (!await verifyPath(registrationPath, 'file', true)) return null;
  const registration = await readJSON(registrationPath, true);
  if (registration === undefined) return null;
  requireValue(registration?.protocol === protocol && registration.brokerInstanceId !== undefined,
    'UNSUPPORTED_VERSION', 'Finish old sessions and stop the old broker with its matching CLI before upgrading.');
  requireValue(registration.endpoint === endpoint && registration.runtimeId === instance &&
    uuid.safeParse(registration.brokerInstanceId).success && Number.isSafeInteger(registration.pid) && registration.pid > 0,
    'INVALID_REGISTRATION', 'The broker registration is invalid.');
  return registration;
}

async function readCredentials(signal) {
  checkConnectionCancellation(signal);
  const registration = await readRegistration();
  checkConnectionCancellation(signal);
  const pin = process.env.VTB_BROKER_INSTANCE_ID;
  requireValue(pin === undefined || pin === registration?.brokerInstanceId && !processGone(registration.pid),
    'STALE_INSTANCE', 'The selected broker instance is unavailable. Inspect the runtime before reconnecting.');
  requireValue(registration && !processGone(registration.pid), 'BROKER_UNAVAILABLE', 'No live local broker. Check info and start --foreground in an approved persistent terminal.');
  let file = delegated ? process.env.VTB_CREDENTIAL_FILE : operatorPath;
  requireValue(file && path.isAbsolute(file), 'AUTHENTICATION_FAILED', 'Select an absolute credential file.');
  await verifyPath(runtimeDirectory, 'directory');
  let binding;
  if (managed) {
    // Resolve once per connection. Never follow an arbitrary path from a
    // binding, replace an explicit pin, or reconnect a submitted request.
    requireValue(path.relative(runtimeDirectory, path.dirname(file)) === '',
      'INVALID_BINDING', 'Select a binding in this runtime.');
    file = path.join(runtimeDirectory, path.basename(file));
    requireValue(await verifyPath(file, 'file', true), 'AUTHENTICATION_FAILED', 'No managed binding.');
    binding = validateBinding(runtimeDirectory, file, await readJSON(file), registration.runtimeId);
    requireValue(binding.brokerInstanceId === registration.brokerInstanceId,
      'STALE_INSTANCE', 'The managed binding is for another broker instance.');
    file = path.join(runtimeDirectory, 'client-' + binding.principalId + '.json');
  }
  const exists = await verifyPath(file, 'file', true);
  if (windows) await windowsSecurity('Check', file, signal);
  else requireValue(await verifyPath(endpoint, 'socket', true), 'BROKER_UNAVAILABLE', 'The local broker socket is missing.');
  requireValue(exists, 'AUTHENTICATION_FAILED', 'No client credential.');
  const credential = await readJSON(file);
  requireValue(uuid.safeParse(credential?.principalId).success && typeof credential.token === 'string' && /^[a-f0-9]{64}$/.test(credential.token),
    'AUTHENTICATION_FAILED', 'Invalid client credential.');
  requireValue(credential.bindingId === binding?.bindingId && (!binding || credential.principalId === binding.principalId),
    'AUTHENTICATION_FAILED', 'The credential does not match this binding.');
  checkConnectionCancellation(signal);
  return { credential: { principalId: credential.principalId, token: credential.token }, registration, binding };
}

// One bounded JSON-lines connection. The broker never exposes a TCP listener.
export class JsonPeer extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(4096);
    this.length = 0;
    this.decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    this.closed = false;
    socket.on('data', data => this.receive(data));
    socket.on('error', error => this.emit('fault', error));
    socket.on('close', () => {
      this.closed = true;
      this.emit('closed');
    });
  }

  receive(data) {
    let start = 0;
    while (start < data.length && !this.socket.destroyed) {
      const lf = data.indexOf(10, start);
      const end = lf === -1 ? data.length : lf;
      const length = this.length + end - start;
      if (length >= maxFrameBytes) return this.socket.destroy();
      if (length > this.buffer.length) {
        const next = Buffer.allocUnsafe(Math.min(maxFrameBytes, Math.max(length, this.buffer.length * 2)));
        this.buffer.copy(next, 0, 0, this.length);
        this.buffer = next;
      }
      data.copy(this.buffer, this.length, start, end);
      this.length = length;
      if (lf === -1) return;
      let message;
      try {
        message = JSON.parse(this.decoder.decode(this.buffer.subarray(0, length)));
      } catch {
        return this.socket.destroy();
      }
      this.length = 0;
      start = lf + 1;
      this.emit('message', message);
    }
  }

  send(message) {
    if (this.closed || this.socket.destroyed || this.socket.writableEnded || !this.socket.writable) return false;
    const line = JSON.stringify(message) + '\n';
    if (this.socket.writableLength + Buffer.byteLength(line) > maxFrameBytes) {
      this.socket.destroy();
      return false;
    }
    try { this.socket.write(line); }
    catch (error) {
      // Once handed to the stream, delivery may be unknown. Closing the
      // peer rejects outstanding requests with that distinction intact.
      this.socket.destroy(error);
    }
    return true;
  }

  close() {
    this.socket.end();
  }
}

export class BridgeClient extends EventEmitter {
  constructor(peer, registration) {
    super();
    this.peer = peer;
    this.registration = registration;
    // Local discovery pins the PID before hello. An SSH peer supplies its
    // remote identity at hello, after OpenSSH authenticates the host.
    const current = message => this.registration &&
      message.runtimeId === this.registration.runtimeId &&
      message.brokerInstanceId === this.registration.brokerInstanceId;
    this.requests = new Map();
    this.timedOut = false;
    this.nextId = 1;
    peer.on('message', message => {
      if (message?.event) {
        if (!event.safeParse(message).success || !current(message)) return peer.socket.destroy();
        this.emit('event', message);
        return;
      }
      if (!requestId.safeParse(message?.id).success || message.id >= this.nextId) return peer.socket.destroy();
      const pending = this.requests.get(message.id);
      // A locally timed-out request may still have a reply in flight.
      if (!pending) return;
      this.requests.delete(message.id);
      clearTimeout(pending.timer);
      const failed = Object.hasOwn(message, 'error');
      const validEnvelope = failed ? failure.safeParse(message).success :
        Object.hasOwn(message, 'result') && Object.keys(message).length === 2;
      if (!validEnvelope) {
        pending.reject(new BridgeError('STATE_UNKNOWN', 'Invalid broker response. Check the session before retrying.'));
        peer.socket.destroy();
      } else if (failed) {
        pending.reject(new BridgeError(message.error.code, message.error.message));
      } else if (pending.method === 'hello' && message.result && message.result.protocol !== protocol) {
        pending.reject(new BridgeError('UNSUPPORTED_VERSION', 'Use a broker supporting protocol ' + protocol + '.'));
        peer.socket.destroy();
      } else if (message.result && ['hello', 'info', 'ping'].includes(pending.method) &&
        !(pending.method === 'hello' && !this.registration) &&
        (!current(message.result) || (pending.method === 'hello' ? message.result.pid : message.result.health?.pid) !== this.registration.pid ||
          pending.method === 'ping' && message.result.pid !== this.registration.pid)) {
        pending.reject(new BridgeError('STALE_INSTANCE', 'The broker does not match its registration.'));
        peer.socket.destroy();
      } else if (!Object.hasOwn(contract, pending.method) || !contract[pending.method].result.safeParse(message.result).success) {
        pending.reject(new BridgeError('STATE_UNKNOWN', 'Invalid broker response. Check the session before retrying.'));
        peer.socket.destroy();
      } else {
        if (pending.method === 'hello' && !this.registration) {
          const { runtimeId, brokerInstanceId, pid } = message.result;
          this.registration = { runtimeId, brokerInstanceId, pid };
        }
        pending.resolve(message.result);
      }
    });
    peer.on('closed', () => {
      for (const request of this.requests.values()) {
        clearTimeout(request.timer);
        request.reject(new BridgeError('STATE_UNKNOWN', 'The bridge connection closed. Read the session before retrying input.'));
      }
      this.requests.clear();
      this.emit('closed');
    });
  }

  request(method, params = {}, timeoutMs) {
    timeoutMs ??= viewRequestTimeoutMs(method, params, Boolean(this.sshHost)) ?? 15000;
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        // The broker may still have an outstanding operation. A pool must
        // dispose of this connection even if the caller catches the error.
        this.timedOut = true;
        this.requests.delete(id);
        reject(new BridgeError('REQUEST_TIMEOUT', 'The bridge did not respond in time. Read the session before retrying input.'));
      }, timeoutMs);
      this.requests.set(id, { method, resolve, reject, timer });
      try {
        if (!this.peer.send({ id, method, params, brokerInstanceId: this.registration?.brokerInstanceId })) {
          throw new BridgeError('DISCONNECTED', 'The bridge could not accept the request.');
        }
      } catch (error) {
        clearTimeout(timer);
        this.requests.delete(id);
        reject(error);
      }
    });
  }

  close() {
    this.peer.close();
  }
}

async function connectExisting(role, lifecycleEvents = false, signal) {
  const { credential, registration, binding } = await readCredentials(signal);
  checkConnectionCancellation(signal);
  const socket = net.createConnection(endpoint);
  const client = new BridgeClient(new JsonPeer(socket), registration);
  const cancel = () => socket.destroy();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    checkConnectionCancellation(signal);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        finish(new BridgeError('BROKER_UNAVAILABLE', 'The local broker connection timed out.'));
      }, localConnectMs);
      function finish(error) {
        clearTimeout(timer);
        socket.off('connect', connected);
        socket.off('error', unavailable);
        socket.off('close', unavailable);
        if (error) reject(error);
        else resolve();
      }
      const connected = () => finish();
      const unavailable = () => finish(new BridgeError('BROKER_UNAVAILABLE', 'The local terminal bridge is not running.'));
      socket.once('connect', connected);
      socket.once('error', unavailable);
      socket.once('close', unavailable);
    });
    client.hello = await client.request('hello', {
      minProtocol: protocol, maxProtocol: protocol,
      ...credential, role, lifecycleEvents, permissionProfile: process.env.CODEX_PERMISSION_PROFILE ?? null,
    }, localHelloMs);
    requireValue(client.hello.access.principalId === credential.principalId && client.hello.runtimeId === instance, 'STALE_INSTANCE', 'Unexpected bridge runtime.');
    requireValue(!binding || client.hello.access.role !== 'control' &&
      client.hello.access.role === (role ?? binding.policy.role) && client.hello.access.displayName === binding.policy.displayName &&
      client.hello.access.requireConversation === binding.policy.requireConversation,
    'FORBIDDEN', 'Unexpected managed identity.');
    checkConnectionCancellation(signal);
    return client;
  } catch (error) {
    socket.destroy();
    checkConnectionCancellation(signal);
    if (['STATE_UNKNOWN', 'DISCONNECTED', 'REQUEST_TIMEOUT'].includes(error.code) && processGone(registration.pid)) {
      throw new BridgeError('BROKER_UNAVAILABLE', 'The registered broker exited during connection.');
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

async function startBroker(role, lifecycleEvents, signal) {
  await prepareRuntimeDirectory(signal);
  checkConnectionCancellation(signal);
  const logPath = path.join(runtimeDirectory, 'broker.log');
  const log = openSync(logPath, 'a', 0o600);
  let child, failed;
  try {
    child = spawn(process.execPath, [brokerPath, '--auto'], {
      detached: true, windowsHide: true, stdio: ['ignore', log, log], env: process.env,
    });
    child.once('error', () => { failed = true; });
    child.once('exit', code => { if (code !== 2) failed = true; });
    child.unref();
  } catch {
    failed = true;
  } finally {
    closeSync(log);
  }

  const deadline = performance.now() + brokerPublishWaitMs;
  while (performance.now() < deadline) {
    // Even if our contender has failed, another authorized starter may have
    // published the winning broker. Probe before honoring that failure.
    try {
      return await connectExisting(role, lifecycleEvents, signal);
    } catch (error) {
      if (error.code !== 'BROKER_UNAVAILABLE') throw error;
      if (failed) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(0, deadline - performance.now()))));
    }
  }
  checkConnectionCancellation(signal);
  throw new BridgeError('BROKER_START_FAILED', 'No healthy broker. Check the private broker.log and run start --foreground in an approved persistent operator terminal.');
}

export async function runRelay() {
  checkPermissionProfile();
  requireValue(!managed, 'FORBIDDEN', 'Managed bindings are local only.');
  const { serveRelay } = await import('./ssh.js');
  return serveRelay(process.stdin, process.stdout, connectExisting);
}

export async function connectBridge({ role, autoStart = false, lifecycleEvents = false, signal } = {}) {
  checkConnectionCancellation(signal);
  checkPermissionProfile();
  if (process.env.VTB_SSH_HOST !== undefined) {
    requireValue(!managed, 'FORBIDDEN', 'Managed bindings are local only.');
    const { connectSsh } = await import('./ssh.js');
    return connectSsh(role, lifecycleEvents, signal);
  }
  try {
    return await connectExisting(role, lifecycleEvents, signal);
  } catch (error) {
    if (delegated || process.env.VTB_BROKER_INSTANCE_ID !== undefined || !autoStart || error.code !== 'BROKER_UNAVAILABLE') throw error;
    return startBroker(role, lifecycleEvents, signal);
  }
}

// Names are local conveniences. Only the resolved UUID crosses the wire.
export async function resolveSession(client, identifier) {
  if (uuid.safeParse(identifier).success) return identifier;
  const match = (await client.request('list')).find(item => item.name === identifier);
  requireValue(match, 'SESSION_NOT_FOUND', 'No such terminal session.');
  return match.id;
}

export async function readBridgeInfo(client, timeoutMs) {
  const info = await client.request('info', {}, timeoutMs);
  info.capabilities.features = client.hello.capabilities.filter(name => name.includes('.'));
  // This is the verified path to the broker, independent of any shell or
  // SSH process running inside one of the PTYs.
  info.transport = client.sshHost ? 'ssh' : 'local';
  if (client.sshHost) info.sshHost = client.sshHost;
  return info;
}

export async function unavailableBridgeInfo(error) {
  if (error.code !== 'BROKER_UNAVAILABLE' || process.env.VTB_SSH_HOST !== undefined) throw error;
  const registration = await readRegistration();
  if (!registration) return bridgeInfo();
  return bridgeInfo(null, {
    status: 'unavailable', lastBrokerInstanceId: registration.brokerInstanceId,
    reason: processGone(registration.pid) ? 'OWNER_EXITED' : 'ENDPOINT_UNREACHABLE',
  });
}

export async function discoverBridge(role) {
  let client;
  try {
    client = await connectBridge({ role });
    return await readBridgeInfo(client);
  } catch (error) {
    return unavailableBridgeInfo(error);
  } finally {
    client?.close();
  }
}
