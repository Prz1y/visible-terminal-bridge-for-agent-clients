import net from 'node:net';
import path from 'node:path';
import { BridgeError, requireValue } from './errors.js';
import { TerminalSession, validateSize } from './session.js';
import { registerSecret, childEnvironment } from './secrets.js';
import {
  findView, openView, focusView, closeView, listViews, endViews, attachViewer, detachViewer, viewerReady, resizeViewer,
} from './views.js';
import {
  JsonPeer, secureEndpoint, bridgeInfo, checkPermissionProfile, endpoint, prepareRuntimeDirectory,
  publishRegistration, removeRegistration,
} from './ipc.js';
import { capabilities, maxPending, negotiate, protocol, requestId, validateRequest } from './protocol.js';
import {
  agentLabel, authenticate, authorize, bootstrap, grant, invalidate, removeCredentials, secretRecipient, visibleSession,
} from './access.js';

let ready = false;
const sessions = new Map();
const starting = new Set();
const active = session => ['running', 'closing'].includes(session.status);
const busy = () => starting.size > 0 || [...sessions.values()].some(active);
const peers = new Set();
let stopping = false;

function sessionFor(identifier) {
  const session = sessions.get(identifier);
  requireValue(session, 'SESSION_NOT_FOUND', 'No such terminal session.');
  return session;
}

async function newSession(context, params) {
  const { name, args = [], cols = 100, rows = 30 } = params;
  const program = params.program || (process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || '/bin/sh');
  const cwd = path.resolve(params.cwd || process.cwd());
  requireValue(typeof program === 'string' && program.length > 0 && Array.isArray(args) &&
    args.every(argument => typeof argument === 'string'), 'INVALID_PROGRAM', 'Specify a program and string arguments.');
  requireValue(name === undefined || typeof name === 'string' && name.trim().length > 0 &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name),
  'INVALID_NAME', 'Specify a nonempty session name that is not a session ID.');
  requireValue(!name || ![...sessions.values(), ...starting].some(session => session.name === name),
    'NAME_EXISTS', 'A session with that name already exists.');
  validateSize(cols, rows);
  const env = childEnvironment(params, context.access.principalId);
  const session = new TerminalSession({ name, program, cols, rows });
  starting.add(session);
  try {
    await session.start({ args, cwd, env, cols, rows });
  } catch (error) {
    session.dispose();
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('SPAWN_FAILED', 'Could not start the requested terminal program.');
  } finally {
    starting.delete(session);
  }
  sessions.set(session.id, session);
  if (context.access.sessions !== '*') context.access.sessions.push(session.id);
  session.once('end', () => endViews(session, { keepManual: !session.closeRequested }));
  return session.info();
}

function attachedViewer(context, viewId) {
  requireValue(context.viewer, 'NOT_ATTACHED', 'Attach to a session first.');
  requireValue(context.viewer.viewId === viewId, 'VIEW_NOT_FOUND', 'No such attached view.');
  return context.viewer;
}

async function dispatch(context, method, params) {
  if (stopping) throw new BridgeError('BROKER_STOPPING', 'The local bridge is stopping.');
  authorize(context, method, params, findView);
  const { principalId } = context.access;
  const visible = session => visibleSession(context, session.id);
  switch (method) {
    case 'grant':
      return grant(params);
    case 'rotate':
    case 'revoke':
      return invalidate(params.principalId, method === 'rotate');
    case 'ping':
      return { running: true, pid: process.pid, sessions: [...sessions.values()].filter(visible).length };
    case 'info':
      return { ...bridgeInfo(true), access: context.access };
    case 'list': {
      const { status = 'all' } = params;
      return [...sessions.values()].filter(visible)
        .filter(session => status === 'all' || (status === 'active' ? active(session) : session.status === status))
        .map(session => ({ ...session.info(), ...listViews(context, session) }));
    }
    case 'secret':
      return registerSecret(params.value, secretRecipient(context, params.principalId));
    case 'create':
      return newSession(context, params);
    case 'snapshot':
      return sessionFor(params.session).snapshot(params);
    case 'wait':
      return sessionFor(params.session).waitFor(params, context.abort.signal);
    case 'acquire':
      return sessionFor(params.session).acquire(agentLabel(context, params.agent), principalId);
    case 'release':
      return sessionFor(params.session).release(params.lease, principalId);
    case 'input':
      return sessionFor(params.session).agentInput(params, context.abort.signal, principalId);
    case 'open':
      return openView(context, sessionFor(params.session), params);
    case 'focus':
      return focusView(params.viewId);
    case 'close-view':
      return closeView(params.viewId);
    case 'attach':
      return attachViewer(context, sessionFor(params.session), params);
    case 'view-ready':
      return viewerReady(attachedViewer(context, params.viewId));
    case 'human-input': {
      const { session } = attachedViewer(context, params.viewId);
      await session.humanInput(params.text, principalId);
      return { control: session.info().control };
    }
    case 'human-takeover':
      return attachedViewer(context, params.viewId).session.takeover(principalId);
    case 'human-grant':
      return attachedViewer(context, params.viewId).session.grant();
    case 'resize':
      return resizeViewer(attachedViewer(context, params.viewId), params);
    case 'detach':
      attachedViewer(context, params.viewId);
      detachViewer(context);
      return { detached: true };
    case 'close': {
      const session = sessionFor(params.session);
      if (context.access.role === 'agent' && session.status === 'running') {
        requireValue(params.confirm === true, 'CONFIRM_REQUIRED', 'Closing a PTY requires explicit user authorization.');
        session.checkLease(params.lease, principalId);
        requireValue(session.control.agent === agentLabel(context, params.agent), 'AGENT_CONTROL', 'Another agent owns this lease.');
      }
      const result = await session.close();
      if (!result.pending) endViews(session);
      return result;
    }
    case 'forget': {
      const session = sessions.get(params.session);
      requireValue(session, 'SESSION_NOT_FOUND', 'Specify an existing session ID.');
      requireValue(!active(session), 'SESSION_ACTIVE', 'Active sessions cannot be forgotten.');
      endViews(session, { forget: true });
      sessions.delete(session.id);
      session.dispose();
      return { session: session.id, forgotten: true };
    }
    case 'stop':
      requireValue(!busy(),
        'SESSIONS_RUNNING', 'Close active terminal sessions explicitly before stopping the bridge.');
      stopping = true;
      return { stopping: true };
    default:
      throw new BridgeError('UNKNOWN_METHOD', 'Unknown bridge method.');
  }
}

const server = net.createServer(socket => {
  // No handshake is accepted on a connection opened before OS protection.
  if (!ready) {
    socket.on('error', () => {});
    socket.setTimeout(3000, () => socket.destroy());
    socket.on('data', () => socket.destroy());
    return;
  }
  const peer = new JsonPeer(socket);
  const context = { peer, access: null, viewer: null, abort: new AbortController() };
  const pending = new Set();
  const { runtimeId, brokerInstanceId } = bridgeInfo();
  let sequence = 0;
  context.notify = (view, event, data) => peer.send({
    event, runtimeId, brokerInstanceId, sessionId: view.session.id, viewId: view.viewId, sequence: ++sequence, ...data,
  });
  peers.add(peer);
  const handshake = setTimeout(() => {
    if (!context.access) socket.destroy();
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
      requireValue(context.access || message.method === 'hello',
        'AUTHENTICATION_FAILED', 'Authenticate before requesting terminal operations.');
      const params = validateRequest(message);
      let result;
      if (message.method === 'hello') {
        requireValue(!context.access, 'ALREADY_AUTHENTICATED', 'This connection is already authenticated.');
        negotiate(params);
        checkPermissionProfile(params.permissionProfile);
        const access = authenticate(context, params);
        clearTimeout(handshake);
        result = { authenticated: true, protocol, capabilities, access, runtimeId, brokerInstanceId };
      } else {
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
  for (const cleanup of [removeRegistration, removeCredentials]) {
    try { await cleanup(); }
    catch (error) { console.error('Could not remove private runtime file:', error.code || error.name); }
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
  await secureEndpoint();
  bootstrap();
  ready = true;
  publishRegistration();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (stopping) return;
      if (busy()) {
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
