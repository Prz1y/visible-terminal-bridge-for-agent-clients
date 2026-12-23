import net from 'node:net';
import path from 'node:path';
import { BridgeError, requireValue } from './errors.js';
import { TerminalSession, validateSize } from './session.js';
import { subscribe, unsubscribe } from './subscriptions.js';
import { Audit } from './audit.js';
import { unknownOperation } from './input.js';
import { registerSecret, childEnvironment, revokeRecipient, revokeSecret, secretStatus } from './secrets.js';
import {
  findView, openView, focusView, closeView, listViews, endViews, attachViewer, detachViewer, viewerReady, resizeViewer,
} from './views.js';
import {
  JsonPeer, secureEndpoint, bridgeInfo, checkPermissionProfile, endpoint, prepareRuntimeDirectory, runtimeDirectory,
} from './ipc.js';
import { claimRuntime, identity, publishRegistration, releaseRuntime } from './ownership.js';
import { retained as survivor, recoveryWindow } from './recovery.js';
import { capabilities, maxPending, negotiate, protocol, requestId, validateRequest } from './protocol.js';
import {
  agentLabel, allowed, authenticate, authorize, bootstrap, forgetScope, grant, invalidate, secretRecipient, visibleSession, visibleView,
} from './access.js';

let ready = false;
let claimed = false;
let audit;
let graceMs;
const health = {
  status: 'ready', pid: process.pid, startedAt: new Date().toISOString(),
  launch: (survivor || process.argv[2] === '--auto') ? 'auto' : 'foreground',
};
const sessions = new Map();
const starting = new Set();
const retained = new Set();
const watchers = new Set();
const active = session => ['running', 'closing'].includes(session.status);
const busy = () => starting.size > 0 || [...sessions.values()].some(active);
const peers = new Set();
let stopping = false;

function limit(key, fallback) {
  const value = Number(process.env[key] ?? fallback);
  requireValue(Number.isSafeInteger(value) && value > 0, 'INVALID_LIMIT', 'Expected a positive integer for ' + key);
  return value;
}

function lifecycle(session, transition, view, principalId) {
  audit.lifecycle(session, transition, view, principalId);
  for (const context of watchers) {
    if (view ? visibleView(context, view) : visibleSession(context, session.id)) {
      context.notify({ session, viewId: view?.viewId ?? null }, 'lifecycle', { transition, at: new Date().toISOString() });
    }
  }
}

function forget(session, principalId) {
  requireValue(!active(session), 'SESSION_ACTIVE', 'Active sessions cannot be forgotten.');
  endViews(session, { forget: true });
  retained.delete(session);
  sessions.delete(session.id);
  lifecycle(session, 'forgotten', null, principalId);
  forgetScope(session.id);
  session.dispose();
}

function sessionFor(identifier) {
  const session = sessions.get(identifier);
  requireValue(session, 'SESSION_NOT_FOUND', 'No such terminal session.');
  return session;
}

async function newSession(context, params) {
  requireValue(!survivor, 'RECOVERY_ONLY', 'Create new sessions in the original runtime.');
  requireValue(starting.size + sessions.size - retained.size < health.limits.activeSessions,
    'SESSION_LIMIT', 'Active session capacity reached. Inspect active sessions.');
  const { name, args = [], cols = 100, rows = 30, captureOutput } = params;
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
  const { principalId } = context.access;
  requireValue(!captureOutput || !Object.keys(params.envRefs ?? {}).length,
    'PRIVATE_SESSION', 'Output capture cannot be combined with private environment references.');
  const env = childEnvironment(params, principalId);
  const envRecipient = Object.keys(params.envRefs ?? {}).length ? principalId : null;
  const session = new TerminalSession({ name, program, cols, rows, envRecipient, captureOutput });
  starting.add(session);
  try {
    const recovery = graceMs && !envRecipient ? {
      root: runtimeDirectory, session: session.id, ownerPid: process.pid,
      brokerInstanceId: identity.brokerInstanceId, milliseconds: graceMs,
    } : undefined;
    await session.start({ args, cwd, env, cols, rows, recovery });
  } catch (error) {
    session.dispose();
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('SPAWN_FAILED', 'Could not start the requested terminal program.');
  } finally {
    starting.delete(session);
  }
  if (context.access.sessions !== '*') context.access.sessions.push(session.id);
  registerSession(session, principalId);
  audit.connected(context, session);
  if (envRecipient) session.decision('secret-use', principalId, 'accepted', null, null, params.operationId);
  return session.info();
}

function registerSession(session, principalId) {
  sessions.set(session.id, session);
  session.on('state', (transition, view) => lifecycle(session, transition, view));
  audit.watch(session);
  lifecycle(session, 'created', null, principalId);
  session.once('end', () => {
    lifecycle(session, session.status);
    endViews(session, { keepManual: !session.closeRequested });
    retained.add(session);
    if (retained.size > health.limits.retainedSessions) forget(retained.values().next().value);
  });
}

async function adoptSurvivor() {
  const { terminal, ended, sourceSession, sourceInstance, claimBy } = survivor;
  requireValue(!ended() && Date.now() < claimBy, 'RECOVERY_UNAVAILABLE', 'The recovery window ended.');
  const session = new TerminalSession({ name: 'recovered-' + sourceSession.slice(0, 8),
    program: 'retained-pty', cols: terminal.cols, rows: terminal.rows });
  await session.adopt(terminal);
  registerSession(session, null);
  // The helper holds only this PTY. An unclaimed console has a bounded
  // lifetime even when its original owner exited without cleanup.
  const expire = setTimeout(() => {
    session.close().catch(() => process.exit(1));
    setTimeout(() => process.exit(1), 6000).unref();
  }, Math.max(1, claimBy - Date.now()));
  session.on('state', (transition, view) => {
    if (transition === 'attached' && view.context?.access.role === 'control' &&
        session.privateView?.viewId === view.viewId) clearTimeout(expire);
  });
  session.once('end', () => {
    clearTimeout(expire);
    // Let an outstanding close reply and final viewer frame drain first.
    setTimeout(() => {
      if (!stopping) {
        stopping = true;
        shutdown();
      }
    }, 1000);
  });
  terminal.resume();
  return { sourceSession, sourceInstance, session: session.id, pid: session.pid, claimBy };
}

function attachedViewer(context, viewId) {
  requireValue(context.viewer, 'NOT_ATTACHED', 'Attach to a session first.');
  requireValue(context.viewer.viewId === viewId, 'VIEW_NOT_FOUND', 'No such attached view.');
  return context.viewer;
}

// Check live ownership at the broker even if the viewer has a stale frame.
// The explicit human-takeover action remains available under either policy.
function implicitWriter(context, viewId) {
  const view = attachedViewer(context, viewId);
  view.session.expire();
  requireValue(view.autoTakeover || view.session.control.owner !== 'agent',
    'TAKEOVER_REQUIRED', 'Press Ctrl+] then t before typing. No input was sent.');
  return view.session;
}

async function dispatch(context, method, params, brokerInstanceId) {
  if (stopping) throw new BridgeError('BROKER_STOPPING', 'The local bridge is stopping.');
  authorize(context, method, params, findView);
  if (params.session && method !== 'logs') audit.connected(context, sessions.get(params.session));
  const { principalId } = context.access;
  const visible = session => visibleSession(context, session.id);
  const revalidate = session => {
    requireValue(!context.abort.signal.aborted && !context.peer.socket.destroyed,
      'DISCONNECTED', 'The client disconnected before submission.');
    requireValue(identity.brokerInstanceId === brokerInstanceId, 'STALE_INSTANCE', 'The broker instance changed.');
    authorize(context, method, params, findView);
    const current = params.viewId ? attachedViewer(context, params.viewId).session : sessionFor(params.session);
    requireValue(current === session, 'SESSION_NOT_FOUND', 'The original session is no longer available.');
  };
  switch (method) {
    case 'grant':
      return grant(params);
    case 'rotate':
    case 'revoke': {
      const result = invalidate(params.principalId, method === 'rotate');
      revokeRecipient(params.principalId);
      for (const session of sessions.values()) session.revoke(params.principalId, method === 'rotate' ? 'ROTATED' : 'REVOKED');
      return result;
    }
    case 'ping':
      return { running: true, ...identity, health, pid: process.pid, sessions: [...sessions.values()].filter(visible).length };
    case 'info':
      return { ...bridgeInfo(identity.brokerInstanceId, health), access: context.access };
    case 'list': {
      const { status = 'all' } = params;
      return [...sessions.values()].filter(visible)
        .filter(session => status === 'all' || (status === 'active' ? active(session) : session.status === status))
        .map(session => ({ ...session.info(), ...listViews(context, session) }));
    }
    case 'secret':
      return registerSecret(params, secretRecipient(context, params.principalId), principalId);
    case 'secret-status':
      return secretStatus(params.ref, principalId, context.access.role === 'control');
    case 'revoke-secret':
      return revokeSecret(params.ref);
    case 'logs':
      if (params.recording) sessions.get(params.session)?.requireDisclosure(context);
      return audit.query(params, context.access);
    case 'subscribe':
      return subscribe(context, sessionFor(params.session), params.since, params.preferDelta);
    case 'unsubscribe':
      return unsubscribe(context, params.subscriptionId);
    case 'create':
      return newSession(context, params);
    case 'output': {
      const session = sessionFor(params.session);
      session.requireDisclosure(context);
      requireValue(session.output, 'OUTPUT_DISABLED', 'Output capture must be enabled when creating this PTY.');
      return { session: session.id, status: session.status, exit: session.exit, ...session.output.read(params) };
    }
    case 'snapshot':
    case 'wait': {
      const session = sessionFor(params.session);
      const result = await session.disclose(context, () =>
        method === 'snapshot' ? session.snapshot(params) : session.waitFor(params, context.abort.signal));
      revalidate(session);
      if (allowed(context, 'input')) session.observed(principalId, (result.snapshot ?? result).control, params.conversationId);
      return result;
    }
    case 'acquire': {
      const session = sessionFor(params.session);
      if (session.envRecipient) session.requireDisclosure(context);
      return session.acquire(agentLabel(context, params.agent), principalId, params.ttlMs, params.conversationId);
    }
    case 'renew':
      return sessionFor(params.session).renew(params, principalId);
    case 'release':
      return sessionFor(params.session).release(params.lease, principalId, params.conversationId);
    case 'input': {
      const session = sessionFor(params.session);
      const submit = () => session.agentInput(params, context.abort.signal, principalId, () => revalidate(session));
      if (params.observe) return session.disclose(context, submit);
      if (session.envRecipient) session.requireDisclosure(context);
      return submit();
    }
    case 'operation-status':
      return sessions.get(params.session)?.input.status(principalId, params.operationId, params.conversationId) ??
        unknownOperation(params.session, params.operationId);
    case 'open': {
      const session = sessionFor(params.session);
      session.requireDisclosure(context);
      return openView(context, session, params);
    }
    case 'focus':
      return focusView(params.viewId);
    case 'close-view':
      return closeView(params.viewId);
    case 'attach':
      return attachViewer(context, sessionFor(params.session), params);
    case 'view-ready':
      return viewerReady(attachedViewer(context, params.viewId));
    case 'human-input': {
      const session = implicitWriter(context, params.viewId);
      await session.humanInput(params.text, principalId, params.viewId, context.abort.signal,
        () => revalidate(session), params.private);
      return { control: session.info().control };
    }
    case 'human-private': {
      const session = implicitWriter(context, params.viewId);
      return session.privacy(context, params.viewId, params.active, () => revalidate(session));
    }
    case 'human-takeover':
      return attachedViewer(context, params.viewId).session.takeover(principalId, params.viewId);
    case 'human-grant': {
      const { session } = attachedViewer(context, params.viewId);
      return session.grant(principalId, params.viewId, () => revalidate(session));
    }
    case 'resize': {
      const view = attachedViewer(context, params.viewId);
      view.session.requireDisclosure(context, params.viewId);
      return resizeViewer(view, params);
    }
    case 'detach':
      attachedViewer(context, params.viewId);
      detachViewer(context);
      return { detached: true };
    case 'close': {
      const session = sessionFor(params.session);
      if (context.access.role === 'agent' && session.status === 'running') {
        requireValue(params.confirm === true, 'CONFIRM_REQUIRED', 'Closing a PTY requires explicit user authorization.');
        session.checkLease(params.lease, principalId, undefined, params.conversationId);
        requireValue(session.control.agent === agentLabel(context, params.agent), 'AGENT_CONTROL', 'Another agent owns this lease.');
      }
      revalidate(session);
      session.decision('close', principalId, 'accepted');
      const result = await session.close();
      if (!result.pending) endViews(session);
      return result;
    }
    case 'forget': {
      const session = sessionFor(params.session);
      forget(session, principalId);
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
  const context = { peer, access: null, viewer: null, abort: new AbortController(), limits: health.limits };
  const pending = new Set();
  const { runtimeId, brokerInstanceId } = identity;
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
    watchers.delete(context);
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
      const params = validateRequest(message, brokerInstanceId);
      let result;
      if (message.method === 'hello') {
        requireValue(!context.access, 'ALREADY_AUTHENTICATED', 'This connection is already authenticated.');
        negotiate(params);
        checkPermissionProfile(params.permissionProfile);
        const access = authenticate(context, params);
        if (params.lifecycleEvents) watchers.add(context);
        clearTimeout(handshake);
        result = { authenticated: true, protocol, capabilities, access, runtimeId, brokerInstanceId, pid: process.pid };
      } else {
        try {
          result = await dispatch(context, message.method, params, brokerInstanceId);
        } catch (error) {
          const action = { acquire: 'acquire', renew: 'renew', release: 'release', close: 'close',
            'human-takeover': 'takeover', 'human-grant': 'grant', 'human-private': 'private' }[message.method];
          const session = params.viewId ? context.viewer?.session : sessions.get(params.session);
          if (action && session && error instanceof BridgeError) {
            session.decision(action, context.access.principalId, 'rejected', error.code, params.viewId);
          }
          throw error;
        }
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
  ready = false;
  for (const peer of peers) peer.close();
  const timer = setTimeout(() => {
    for (const peer of peers) peer.socket.destroy();
  }, 500);
  try {
    await new Promise(resolve => server.close(resolve));
    await Promise.all([...sessions.values()].map(session => session.pending));
    for (const session of sessions.values()) session.dispose();
    await audit.close();
    await releaseRuntime();
  } catch (error) {
    console.error('Runtime cleanup failed:', error.code || error.name);
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    process.exit(process.exitCode ?? 0);
  }
}

try {
  checkPermissionProfile();
  graceMs = survivor ? 0 : recoveryWindow();
  health.limits = {
    activeSessions: limit('VTB_MAX_SESSIONS', 32), retainedSessions: limit('VTB_RETAIN_SESSIONS', 32),
    activeViews: limit('VTB_MAX_VIEWS', 16), retainedViews: limit('VTB_RETAIN_VIEWS', 16),
  };
  await prepareRuntimeDirectory();
  audit = new Audit(runtimeDirectory, identity, {
    metadata: process.env.VTB_AUDIT === '1', recording: process.env.VTB_RECORDING === '1',
    segmentBytes: limit('VTB_AUDIT_BYTES', 4194304), keep: limit('VTB_AUDIT_FILES', 4),
  });
  health.audit = audit.status;
  const bind = async () => {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: endpoint, readableAll: false, writableAll: false }, resolve);
    });
    await secureEndpoint();
  };
  // A Windows named pipe dies with its owner. Use its exclusive first bind
  // to serialize crash cleanup before touching any previous owner's files.
  // Unix socket files can survive a crash, so claim before unlink and bind.
  if (process.platform === 'win32') await bind();
  health.lostBrokerInstanceId = await claimRuntime();
  claimed = true;
  if (process.platform !== 'win32') await bind();
  await bootstrap();
  publishRegistration(survivor ? await adoptSurvivor() : undefined);
  ready = true;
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
  if (server.listening) await new Promise(resolve => server.close(resolve));
  if (claimed) await releaseRuntime().catch(() => console.error('Runtime cleanup failed.'));
  const occupied = error.code === 'BROKER_RUNNING' || error.code === 'EADDRINUSE';
  if (!occupied || health.launch === 'foreground') {
    console.error('Could not start the local bridge:', error.code || error.name,
      error instanceof BridgeError ? error.message : 'Check local IPC and the private runtime.');
  }
  process.exit(occupied ? 2 : 1);
}
