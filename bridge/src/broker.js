import net from 'node:net';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { BridgeError, requireValue } from './errors.js';
import { TerminalSession, validateSize } from './session.js';
import { registerSecret, childEnvironment } from './secrets.js';
import {
  openView, focusView, closeView, listViews, endViews, attachViewer, detachViewer, viewerReady, resizeViewer,
} from './views.js';
import {
  JsonPeer, authenticate, bridgeInfo, checkPermissionProfile, endpoint, prepareRuntimeDirectory,
  publishRegistration, removeRegistration,
} from './ipc.js';
import { capabilities, maxPending, negotiate, protocol, requestId, validateRequest } from './protocol.js';

const token = randomBytes(32).toString('hex');
const sessions = new Map();
const peers = new Set();
let stopping = false;

function sessionFor(identifier) {
  const session = sessions.get(identifier);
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
  validateSize(cols, rows);
  const env = childEnvironment(params);
  let session;
  try {
    session = new TerminalSession({ name, program, args, cwd, env, cols, rows });
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('SPAWN_FAILED', 'Could not start the requested terminal program.');
  }
  sessions.set(session.id, session);
  session.once('exit', () => endViews(session, { keepManual: !session.closeRequested }));
  return session.info();
}

function attachedViewer(context, viewId) {
  requireRole(context, 'human');
  requireValue(context.viewer, 'NOT_ATTACHED', 'Attach to a session first.');
  requireValue(context.viewer.viewId === viewId, 'VIEW_NOT_FOUND', 'No such attached view.');
  return context.viewer;
}

async function dispatch(context, method, params) {
  if (stopping) throw new BridgeError('BROKER_STOPPING', 'The local bridge is stopping.');
  switch (method) {
    case 'ping':
      return { running: true, pid: process.pid, sessions: sessions.size };
    case 'info':
      return bridgeInfo(true);
    case 'list': {
      const { status = 'all' } = params;
      requireValue(['active', 'exited', 'all'].includes(status), 'INVALID_STATUS', 'Use active, exited or all.');
      return [...sessions.values()]
        .filter(session => status === 'all' || (session.status === 'exited') === (status === 'exited'))
        .map(session => ({ ...session.info(), ...listViews(session) }));
    }
    case 'secret':
      requireRole(context, 'control');
      return registerSecret(params.value);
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
      return sessionFor(params.session).agentInput(params, context.abort.signal);
    case 'open':
      requireRole(context, 'agent', 'control');
      return openView(sessionFor(params.session), params);
    case 'focus':
      requireRole(context, 'agent', 'control');
      return focusView(params.viewId);
    case 'close-view':
      requireRole(context, 'agent', 'control');
      return closeView(params.viewId);
    case 'attach':
      requireRole(context, 'human');
      return attachViewer(context, sessionFor(params.session), params);
    case 'view-ready':
      return viewerReady(attachedViewer(context, params.viewId));
    case 'human-input': {
      const { session } = attachedViewer(context, params.viewId);
      session.humanInput(params.text);
      return { control: session.info().control };
    }
    case 'human-takeover':
      return attachedViewer(context, params.viewId).session.takeover();
    case 'human-grant':
      return attachedViewer(context, params.viewId).session.grant();
    case 'resize':
      return resizeViewer(attachedViewer(context, params.viewId), params);
    case 'detach':
      attachedViewer(context, params.viewId);
      detachViewer(context);
      return { detached: true };
    case 'close': {
      requireRole(context, 'agent', 'control');
      const session = context.role === 'control' ? sessionFor(params.session) : sessions.get(params.session);
      requireValue(session, 'SESSION_NOT_FOUND', 'Specify an existing session ID.');
      if (context.role === 'agent' && session.status === 'running') {
        requireValue(params.confirm === true, 'CONFIRM_REQUIRED', 'Closing a PTY requires explicit user authorization.');
        session.checkLease(params.lease);
        requireValue(session.control.agent === params.agent, 'AGENT_CONTROL', 'Another agent owns this lease.');
      }
      const result = await session.close();
      if (!result.pending) endViews(session);
      return result;
    }
    case 'forget': {
      requireRole(context, 'agent', 'control');
      const session = sessions.get(params.session);
      requireValue(session, 'SESSION_NOT_FOUND', 'Specify an existing session ID.');
      requireValue(session.status === 'exited', 'SESSION_ACTIVE', 'Only an exited session can be forgotten.');
      endViews(session, { forget: true });
      sessions.delete(session.id);
      session.dispose();
      return { session: session.id, forgotten: true };
    }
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
  const pending = new Set();
  const { runtimeId, brokerInstanceId } = bridgeInfo();
  let sequence = 0;
  context.notify = (view, event, data) => peer.send({
    event, runtimeId, brokerInstanceId, sessionId: view.session.id, viewId: view.viewId, sequence: ++sequence, ...data,
  });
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
    if (!requestId.safeParse(message?.id).success || pending.has(message.id) || pending.size >= maxPending) {
      socket.destroy();
      return;
    }
    pending.add(message.id);
    try {
      const params = validateRequest(message);
      let result;
      if (message.method === 'hello') {
        requireValue(!context.role, 'ALREADY_AUTHENTICATED', 'This connection is already authenticated.');
        negotiate(params);
        requireValue(authenticate(params.token, token), 'AUTHENTICATION_FAILED', 'Invalid bridge authentication.');
        checkPermissionProfile(params.permissionProfile);
        context.role = params.role;
        clearTimeout(handshake);
        result = { authenticated: true, protocol, capabilities, runtimeId, brokerInstanceId };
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
    } finally {
      pending.delete(message.id);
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
