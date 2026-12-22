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
import { BridgeError, requireValue } from './errors.js';
import { ptyBackend } from './pty.js';
import { protocol, capabilities, maxFrameBytes, uuid, contract, event, failure } from './protocol.js';

const windows = process.platform === 'win32';

const defaultDirectory = windows
  ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'VisibleTerminalBridge')
  : path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `visible-terminal-bridge-${process.getuid()}`);

export const runtimeDirectory = path.resolve(process.env.VTB_RUNTIME_DIR || defaultDirectory);
const instance = createHash('sha256').update(windows ? runtimeDirectory.toLowerCase() : runtimeDirectory).digest('hex').slice(0, 24);
export const endpoint = windows ? `\\\\.\\pipe\\visible-terminal-bridge-${instance}` : path.join(runtimeDirectory, 'bridge.sock');
const registrationPath = path.join(runtimeDirectory, 'broker.json');
const brokerPath = fileURLToPath(new URL('./broker.js', import.meta.url));
export const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));
const { name, version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const implementation = { name, version };

// A stopped instance is still discoverable, without starting a broker for a read.
export function bridgeInfo(brokerRunning = false) {
  return {
    ...implementation, protocol, brokerInstanceId: null, platform: process.platform, nodePath: process.execPath, cliPath,
    runtimeId: instance, runtimeDirectory, brokerRunning,
    capabilities: {
      methods: capabilities,
      manualAttach: true, viewerHost: windows ? 'windows-terminal' : null,
      views: windows ? ['window', 'tab'] : [], closeView: true, focus: windows,
      ptyBackend, close: true, listStatus: ['all', 'active', 'exited', 'lost'], forget: true,
      envRefs: true, wsl: windows, observe: ['change', 'text', 'quiet', 'exit'],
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

export function requireLocalOperator() {
  checkPermissionProfile();
  requireValue(!delegated, 'FORBIDDEN', 'Delegated clients cannot start a broker.');
}

async function windowsSecurity(mode, credential) {
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-File', helper, '-Mode', mode, '-Directory', runtimeDirectory,
    '-PipeName', path.win32.basename(endpoint)];
  if (credential) args.push('-Credential', credential);
  try {
    await exec(powershell, args, { windowsHide: true, timeout: 6000 });
  } catch (error) {
    if (error.code === 2) throw new BridgeError('BROKER_UNAVAILABLE', 'The local bridge is not running.');
    throw new BridgeError('UNSAFE_RUNTIME', 'Could not verify private Windows runtime or named pipe access.');
  }
}

async function verifyPath(file, kind, optional = false) {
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

export async function prepareRuntimeDirectory() {
  requireLocalOperator();
  await fs.mkdir(runtimeDirectory, { recursive: true, mode: 0o700 });
  await verifyPath(runtimeDirectory, 'directory');
  for (const file of [registrationPath, operatorPath, path.join(runtimeDirectory, 'broker.log')]) {
    await verifyPath(file, 'file', true);
  }
  if (windows) await windowsSecurity('Prepare', operatorPath);
}

export async function secureEndpoint() {
  if (windows) return windowsSecurity('SealPipe');
  await fs.chmod(endpoint, 0o600);
  await verifyPath(endpoint, 'socket');
}

// No caller-supplied destination. Credentials are published only inside the private directory.
export function publishPrivate(file, value) {
  const temporary = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  try { renameSync(temporary, file); }
  catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function publishRegistration() {
  publishPrivate(registrationPath, { endpoint, pid: process.pid, protocol, runtimeId: instance });
}

export async function removeRegistration() {
  await fs.unlink(registrationPath);
}

async function readJSON(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch { throw new BridgeError('INVALID_REGISTRATION', 'Invalid private bridge file.'); }
}

async function readCredentials() {
  if (!await verifyPath(registrationPath, 'file', true)) {
    throw new BridgeError('BROKER_UNAVAILABLE', 'The local terminal bridge is not running.');
  }
  const file = delegated ? process.env.VTB_CREDENTIAL_FILE : operatorPath;
  requireValue(file && path.isAbsolute(file), 'AUTHENTICATION_FAILED', 'Select an absolute credential file.');
  await verifyPath(runtimeDirectory, 'directory');
  const exists = await verifyPath(file, 'file', true);
  if (windows) await windowsSecurity('Check', file);
  else await verifyPath(endpoint, 'socket');
  const registration = await readJSON(registrationPath);
  requireValue(registration?.protocol === protocol, 'UNSUPPORTED_VERSION', 'Upgrade the broker to protocol 2.');
  requireValue(registration.endpoint === endpoint && registration.runtimeId === instance,
    'INVALID_REGISTRATION', 'The broker registration is invalid.');
  requireValue(exists, 'AUTHENTICATION_FAILED', 'No client credential.');
  const credential = await readJSON(file);
  requireValue(uuid.safeParse(credential?.principalId).success && typeof credential.token === 'string' && /^[a-f0-9]{64}$/.test(credential.token),
    'AUTHENTICATION_FAILED', 'Invalid client credential.');
  return { principalId: credential.principalId, token: credential.token };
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
    if (this.closed || this.socket.destroyed) return false;
    const line = JSON.stringify(message) + '\n';
    if (this.socket.writableLength + Buffer.byteLength(line) > maxFrameBytes) {
      this.socket.destroy();
      return false;
    }
    this.socket.write(line);
    return true;
  }

  close() {
    this.socket.end();
  }
}

export class BridgeClient extends EventEmitter {
  constructor(peer) {
    super();
    this.peer = peer;
    this.requests = new Map();
    this.nextId = 1;
    peer.on('message', message => {
      if (message?.event) {
        if (!event.safeParse(message).success) return peer.socket.destroy();
        this.emit('event', message);
        return;
      }
      const pending = this.requests.get(message?.id);
      if (!pending) return;
      this.requests.delete(message.id);
      clearTimeout(pending.timer);
      if (pending.method === 'hello' && message.result && message.result.protocol !== protocol) {
        pending.reject(new BridgeError('UNSUPPORTED_VERSION', 'Upgrade the broker to protocol 2.'));
      } else if (message.error ? !failure.safeParse(message).success :
        !Object.hasOwn(contract, pending.method) || !contract[pending.method].result.safeParse(message.result).success) {
        pending.reject(new BridgeError('STATE_UNKNOWN', 'Invalid broker response. Check the session before retrying.'));
        peer.socket.destroy();
      } else if (message.error) pending.reject(new BridgeError(message.error.code, message.error.message));
      else pending.resolve(message.result);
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

  request(method, params = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.requests.delete(id);
        reject(new BridgeError('REQUEST_TIMEOUT', 'The bridge did not respond in time. Read the session before retrying input.'));
      }, timeoutMs);
      this.requests.set(id, { method, resolve, reject, timer });
      if (!this.peer.send({ id, method, params })) {
        clearTimeout(timer);
        this.requests.delete(id);
        reject(new BridgeError('DISCONNECTED', 'The bridge could not accept the request.'));
      }
    });
  }

  close() {
    this.peer.close();
  }
}

async function connectExisting(role) {
  const credential = await readCredentials();
  const socket = net.createConnection(endpoint);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new BridgeError('BROKER_UNAVAILABLE', 'The local broker connection timed out.'));
      }, 1000);
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
      socket.once('error', () => { clearTimeout(timer); reject(new BridgeError('BROKER_UNAVAILABLE', 'The local terminal bridge is not running.')); });
    });
    const client = new BridgeClient(new JsonPeer(socket));
    client.hello = await client.request('hello', {
      minProtocol: protocol, maxProtocol: protocol,
      ...credential, role, permissionProfile: process.env.CODEX_PERMISSION_PROFILE ?? null,
    }, 2000);
    requireValue(client.hello.access.principalId === credential.principalId && client.hello.runtimeId === instance, 'STALE_INSTANCE', 'Unexpected bridge runtime.');
    return client;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function startBroker() {
  await prepareRuntimeDirectory();
  const logPath = path.join(runtimeDirectory, 'broker.log');
  const log = openSync(logPath, 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, [brokerPath], {
      detached: true, windowsHide: true, stdio: ['ignore', log, log], env: process.env,
    });
    child.on('error', () => {});
    child.unref();
  } finally {
    closeSync(log);
  }

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const client = await connectExisting('control');
      client.close();
      return;
    } catch (error) {
      if (error.code !== 'BROKER_UNAVAILABLE') throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  throw new BridgeError('BROKER_UNAVAILABLE', 'The broker did not start. Check the private broker log.');
}

export async function connectBridge({ role, autoStart = false } = {}) {
  checkPermissionProfile();
  try {
    return await connectExisting(role);
  } catch (error) {
    if (delegated || !autoStart || error.code !== 'BROKER_UNAVAILABLE') throw error;
    await startBroker();
    return connectExisting(role);
  }
}

// Names are local conveniences. Only the resolved UUID crosses the wire.
export async function resolveSession(client, identifier) {
  if (uuid.safeParse(identifier).success) return identifier;
  const match = (await client.request('list')).find(item => item.name === identifier);
  requireValue(match, 'SESSION_NOT_FOUND', 'No such terminal session.');
  return match.id;
}

export async function discoverBridge(role) {
  let client;
  try {
    client = await connectBridge({ role });
    return await client.request('info');
  } catch (error) {
    if (error.code === 'BROKER_UNAVAILABLE') return bridgeInfo();
    throw error;
  } finally {
    client?.close();
  }
}
