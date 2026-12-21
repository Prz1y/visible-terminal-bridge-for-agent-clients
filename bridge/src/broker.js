import net from 'node:net';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { BridgeError, requireValue } from './errors.js';
import { TerminalSession, validateSize } from './session.js';
import {
  JsonPeer, authenticate, checkPermissionProfile, endpoint, prepareRuntimeDirectory,
  publishRegistration, removeRegistration,
} from './ipc.js';

const token = randomBytes(32).toString('hex');
const sessions = new Map();
const peers = new Set();
const viewers = new Map();
let stopping = false;

function sessionFor(identifier) {
  const session = sessions.get(identifier) || [...sessions.values()].find(value => value.name === identifier);
  requireValue(session, 'SESSION_NOT_FOUND', 'No such terminal session.');
  return session;
}

function requireRole(context, ...roles) {
  requireValue(roles.includes(context.role), 'FORBIDDEN', 'This operation is not available to the connected role.');
}

function newSession(params) {
  const { name, args = [], cols = 100, rows = 30 } = params;
  const program = params.program || (process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || '/bin/sh');
  const cwd = path.resolve(params.cwd || process.cwd());
  requireValue(typeof program === 'string' && program.length > 0 && Array.isArray(args) &&
    args.every(argument => typeof argument === 'string'), 'INVALID_PROGRAM', 'Specify a program and string arguments.');
  requireValue(name === undefined || typeof name === 'string' && name.trim().length > 0 &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name),
  'INVALID_NAME', 'Specify a nonempty session name that is not a session ID.');
  requireValue(!name || ![...sessions.values()].some(session => session.name === name),
    'NAME_EXISTS', 'A session with that name already exists.');
  let session;
  try {
    session = new TerminalSession({ name, program, args, cwd, cols, rows });
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('SPAWN_FAILED', `Could not start the requested terminal program (${error.code || error.message}).`);
  }
  sessions.set(session.id, session);
  viewers.set(session.id, new Set());
  return session.info();
}

function detachViewer(context) {
  const viewer = context.viewer;
  if (!viewer) return;
  context.viewer = null;
  const { session, listeners } = viewer;
  session.off('frame', listeners.frame);
  session.off('control', listeners.control);
  session.off('exit', listeners.exit);
  const group = viewers.get(session.id);
  const primary = group?.values().next().value === viewer;
  group?.delete(viewer);
  const successor = group?.values().next().value;
  if (primary && successor && session.status === 'running') {
    session.resize(successor.cols, successor.rows).catch(() => {});
  }
}

async function attachViewer(context, params) {
  requireValue(!context.viewer, 'ALREADY_ATTACHED', 'This viewer is already attached.');
  const session = sessionFor(params.session);
  validateSize(params.cols, params.rows);
  const group = viewers.get(session.id);
  const first = group.size === 0;
  const viewer = {
    session, cols: params.cols, rows: params.rows,
    listeners: {
      frame: frame => context.peer.send({ event: 'frame', session: session.id, frame }),
      control: control => context.peer.send({ event: 'control', session: session.id, control }),
      exit: info => context.peer.send({ event: 'exit', session: session.id, info }),
    },
  };
  context.viewer = viewer;
  group.add(viewer);
  try {
    if (first && session.status === 'running') await session.resize(params.cols, params.rows);
    requireValue(!context.peer.closed, 'DISCONNECTED', 'The viewer disconnected.');
    session.on('frame', viewer.listeners.frame);
    session.on('control', viewer.listeners.control);
    session.on('exit', viewer.listeners.exit);
    const frame = await session.currentFrame();
    return { frame, primary: group.values().next().value === viewer };
  } catch (error) {
    detachViewer(context);
    throw error;
  }
}

function attachedViewer(context) {
  requireRole(context, 'human');
  requireValue(context.viewer, 'NOT_ATTACHED', 'Attach to a session first.');
  return context.viewer;
}

async function dispatch(context, method, params) {
  if (stopping) throw new BridgeError('BROKER_STOPPING', 'The local bridge is stopping.');
  switch (method) {
    case 'ping':
      return { running: true, pid: process.pid, sessions: sessions.size };
    case 'list':
      return [...sessions.values()].map(session => session.info());
    case 'create':
      requireRole(context, 'agent', 'control');
      return newSession(params);
    case 'snapshot':
      return sessionFor(params.session).snapshot(params);
    case 'wait':
      return sessionFor(params.session).waitFor(params, context.abort.signal);
    case 'acquire':
      requireRole(context, 'agent');
      return sessionFor(params.session).acquire(params.agent);
    case 'release':
      requireRole(context, 'agent');
      return sessionFor(params.session).release(params.lease);
    case 'input':
      requireRole(context, 'agent');
      return sessionFor(params.session).agentInput(params);
    case 'attach':
      requireRole(context, 'human');
      return attachViewer(context, params);
    case 'human-input': {
      const { session } = attachedViewer(context);
      session.humanInput(params.text);
      return { control: session.info().control };
    }
    case 'human-takeover':
      return attachedViewer(context).session.takeover();
    case 'human-grant':
      return attachedViewer(context).session.grant();
    case 'resize': {
      const viewer = attachedViewer(context);
      validateSize(params.cols, params.rows);
      viewer.cols = params.cols;
      viewer.rows = params.rows;
      if (viewers.get(viewer.session.id).values().next().value === viewer && viewer.session.status === 'running') {
        await viewer.session.resize(params.cols, params.rows);
      }
      return viewer.session.info().size;
    }
    case 'detach':
      attachedViewer(context);
      detachViewer(context);
      return { detached: true };
    case 'close':
      requireRole(context, 'control');
      return sessionFor(params.session).close();
    case 'stop':
      requireRole(context, 'control');
      requireValue(![...sessions.values()].some(session => session.status !== 'exited'),
        'SESSIONS_RUNNING', 'Close active terminal sessions explicitly before stopping the bridge.');
      stopping = true;
      return { stopping: true };
    default:
      throw new BridgeError('UNKNOWN_METHOD', 'Unknown bridge method.');
  }
}

const server = net.createServer(socket => {
  const peer = new JsonPeer(socket);
  const context = { peer, role: null, viewer: null, abort: new AbortController() };
  peers.add(peer);
  const handshake = setTimeout(() => {
    if (!context.role) socket.destroy();
  }, 3000);
  peer.on('closed', () => {
    clearTimeout(handshake);
    context.abort.abort();
    detachViewer(context);
    peers.delete(peer);
  });
  peer.on('message', async message => {
    if (!message || !Number.isInteger(message.id)) {
      socket.destroy();
      return;
    }
    try {
      const params = message.params || {};
      let result;
      if (message.method === 'hello') {
        requireValue(!context.role && authenticate(params.token, token), 'AUTHENTICATION_FAILED', 'Invalid bridge authentication.');
        requireValue(['agent', 'control', 'human'].includes(params.role), 'FORBIDDEN', 'Invalid bridge role.');
        checkPermissionProfile(params.permissionProfile);
        context.role = params.role;
        clearTimeout(handshake);
        result = { authenticated: true, protocol: 1 };
      } else {
        requireValue(context.role, 'AUTHENTICATION_FAILED', 'Authenticate before requesting terminal operations.');
        result = await dispatch(context, message.method, params);
      }
      peer.send({ id: message.id, result });
      if (message.method === 'stop' && stopping) setImmediate(shutdown);
    } catch (error) {
      peer.send({ id: message.id, error: {
        code: error instanceof BridgeError ? error.code : 'BRIDGE_ERROR',
        message: error instanceof BridgeError ? error.message : 'The terminal operation failed.',
      } });
      if (!(error instanceof BridgeError)) console.error('Terminal operation failed:', error.name || 'Error');
    }
  });
});

async function shutdown() {
  // Remove our registration while the listener is still bound, so a later
  // broker cannot publish its own registration before this cleanup completes.
  try {
    await removeRegistration(token);
  } catch (error) {
    console.error('Could not remove bridge registration:', error.code || error.name);
  }
  for (const peer of peers) peer.close();
  const timer = setTimeout(() => {
    for (const peer of peers) peer.socket.destroy();
  }, 500);
  try {
    await new Promise(resolve => server.close(resolve));
    await Promise.all([...sessions.values()].map(session => session.pending));
    for (const session of sessions.values()) session.dispose();
  } finally {
    clearTimeout(timer);
    process.exit(0);
  }
}

try {
  checkPermissionProfile();
  await prepareRuntimeDirectory();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: endpoint, readableAll: false, writableAll: false }, resolve);
  });
  await publishRegistration(token);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (stopping) return;
      if ([...sessions.values()].some(session => session.status !== 'exited')) {
        console.error('Active sessions remain. Close them explicitly before stopping the bridge.');
        return;
      }
      stopping = true;
      shutdown();
    });
  }
} catch (error) {
  console.error('Could not start the local bridge:', error.code || error.name);
  process.exit(1);
}
