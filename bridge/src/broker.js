import net from 'node:net';
import path from 'node:path';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { BridgeError, requireValue } from './errors.js';
import { TerminalSession, validateSize } from './session.js';
import { subscribe, unsubscribe } from './subscriptions.js';
import { Audit } from './audit.js';
import { unknownOperation } from './input.js';
import { removeGuided } from './guided.js';
import { registerSecret, childEnvironment, revokeRecipient, revokeSecret, secretStatus } from './secrets.js';
import {
  findView, openView, focusView, closeView, listViews, endViews, attachViewer, detachViewer, viewerReady, resizeViewer,
} from './views.js';
import {
  JsonPeer, secureEndpoint, bridgeInfo, checkPermissionProfile, endpoint, prepareRuntimeDirectory, runtimeDirectory,
} from './ipc.js';
import { claimRuntime, identity, publishRegistration, recordEndpoint, releaseRuntime } from './ownership.js';
import { retained as survivor, recoveryWindow } from './recovery.js';
import { capabilities, maxPending, negotiate, protocol, requestId, validateRequest } from './protocol.js';
import {
  agentLabel, allowed, authenticate, authorize, bootstrap, currentGrant, forgetScope, grant, invalidate, secretRecipient, visibleSession, visibleView,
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
const creations = new Map();
const creationKey = randomBytes(32);
const creationCapacity = 4096;
const creationRetentionMs = 5 * 60 * 1000;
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

function cleanSessionSettings(session) {
  try { removeGuided(identity.brokerInstanceId, session.id); }
  catch (error) { console.error('Guided settings cleanup failed:', error.code || error.name); }
}

function forget(session, principalId) {
  requireValue(!active(session), 'SESSION_ACTIVE', 'Active sessions cannot be forgotten.');
  cleanSessionSettings(session);
  endViews(session, { forget: true });
  retained.delete(session);
  sessions.delete(session.id);
  if (session.creation) session.creation.expires = performance.now() + creationRetentionMs;
  lifecycle(session, 'forgotten', null, principalId);
  forgetScope(session.id);
  session.dispose();
}

function sessionFor(identifier) {
  const session = sessions.get(identifier);
  requireValue(session, 'SESSION_NOT_FOUND', 'No such terminal session.');
  return session;
}

// Match the effective launch regardless of JSON member order. Keep only
// a broker-keyed digest of the launch parameters, including reference IDs.
function creationFingerprint(params) {
  const canonical = JSON.stringify(params, (_, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    }
    return value;
  });
  return createHmac('sha256', creationKey).update(canonical).digest('hex');
}

const attachFailureMessages = {
  UNSUPPORTED_HOST: 'Automatic terminal windows are unsupported on this platform.',
  UNSUPPORTED_PATH: 'The executable, CLI or runtime path cannot be launched by Windows Terminal.',
  LAUNCH_FAILED: 'Could not launch the visible terminal viewer.',
  ATTACH_TIMEOUT: 'The visible terminal viewer did not attach in time.',
  TAB_HOST_CHANGED: 'The target Windows Terminal window changed during launch.',
  VIEW_CLOSED: 'The terminal view was closed before attaching.',
  SESSION_EXITED: 'The terminal session exited before the view attached.',
  SESSION_LOST: 'The PTY owner was lost before the view attached.',
  DISCONNECTED: 'The terminal viewer disconnected before attaching.',
  PRIVATE_SESSION: 'The viewer cannot disclose this private session.',
  HELD_VIEW_LIMIT: 'Held view capacity reached. Close another retained window first.',
};

async function attachCreatedSession(context, session, options) {
  try {
    const view = await openView(context, session, options);
    if (view.state === 'attached') return { view };
    const code = view.reason || 'ATTACH_FAILED';
    return { attachError: { code, message: attachFailureMessages[code] || 'Could not attach a visible terminal view.' } };
  } catch (error) {
    return { attachError: error instanceof BridgeError
      ? { code: error.code, message: error.message }
      : { code: 'ATTACH_FAILED', message: 'Could not attach a visible terminal view.' } };
  }
}

function ensureAttachment(context, session, record, options) {
  if (record?.attachPending) return record.attachPending;
  if (record?.attachOutcome) return record.attachOutcome;
  // A submitted create can survive loss of its requesting peer. Starting a
  // new window is a separate side effect and needs a live authorized peer.
  requireValue(currentGrant(context), 'FORBIDDEN', 'This credential is no longer authorized.');
  requireValue(!context.abort.signal.aborted && !context.peer.socket.destroyed,
    'DISCONNECTED', 'The client disconnected before launching a view.');
  const pending = attachCreatedSession(context, session, { ...options, requestId: options.requestId ?? randomUUID() });
  if (!record) return pending;
  record.attachPending = pending.then(outcome => {
    record.attachOutcome = outcome;
    delete record.attachPending;
    return outcome;
  });
  return record.attachPending;
}

function creationSession(context, id) {
  requireValue(currentGrant(context), 'FORBIDDEN', 'This credential is no longer authorized.');
  const session = sessionFor(id);
  requireValue(visibleSession(context, id), 'FORBIDDEN', 'This session is outside the grant.');
  return session;
}

async function finishCreation(context, id, options, record) {
  const session = creationSession(context, id);
  const attachment = options && await ensureAttachment(context, session, record, options);
  creationSession(context, id);
  audit.connected(context, session);
  const info = session.info();
  if (attachment?.view && ['exited', 'lost'].includes(info.status)) {
    return { ...info, view: { ...attachment.view, readOnly: true, primary: false } };
  }
  return { ...info, ...attachment };
}

async function newSession(context, request) {
  requireValue(currentGrant(context), 'FORBIDDEN', 'This credential is no longer authorized.');
  requireValue(!survivor, 'RECOVERY_ONLY', 'Create new sessions in the original runtime.');
  const { principalId } = context.access;
  const operationId = request.operationId?.toLowerCase();
  const attach = request.attach === true;
  const attachOptions = attach ? {
    readOnly: request.attachOptions?.readOnly ?? false,
    tabOf: request.attachOptions?.tabOf?.toLowerCase(),
    requestId: request.attachOptions?.requestId ?? (operationId && `create:${operationId}`),
    autoTakeover: request.attachOptions?.autoTakeover,
  } : undefined;
  // CLI, MCP and raw callers may spell defaults differently. Fingerprint
  // exactly the options that will reach the backend, before consuming refs.
  const params = {
    program: process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || '/bin/sh',
    args: [], cols: 100, rows: 30, envRefs: {}, wsl: false, captureOutput: false, holdOnExit: 'never', ...request,
    cwd: path.resolve(request.cwd || process.cwd()), operationId, attach, attachOptions,
  };
  const key = params.operationId && principalId + '/' + params.operationId;
  let digest;
  if (key) {
    digest = creationFingerprint(params);
    const old = creations.get(key);
    const now = performance.now();
    if (old && !(old.expires <= now)) {
      requireValue(old.digest === digest, 'OPERATION_CONFLICT', 'This create operation ID was already used with different parameters.');
      requireValue(!old.unknown, 'STATE_UNKNOWN', 'Terminal startup could not be confirmed. Inspect session inventory.');
      return finishCreation(context, old.pending ? await old.pending : old.sessionId, attachOptions, old);
    }
    if (old) creations.delete(key);
    if (creations.size >= creationCapacity) {
      for (const [id, record] of creations) if (record.expires <= now) creations.delete(id);
      requireValue(creations.size < creationCapacity, 'OPERATION_LIMIT', 'Create operation capacity reached. Wait for older records to expire.');
    }
  }
  // Check the requested host and open permission before consuming any
  // secret references or creating a PTY. A replay uses its original receipt.
  if (attach) authorize(context, 'open', { tabOf: attachOptions.tabOf }, findView);
  requireValue(starting.size + sessions.size - retained.size < health.limits.activeSessions,
    'SESSION_LIMIT', 'Active session capacity reached. Inspect active sessions.');
  const { name, args, cols, rows, captureOutput, holdOnExit, program, cwd } = params;
  requireValue(typeof program === 'string' && program.length > 0 && Array.isArray(args) &&
    args.every(argument => typeof argument === 'string'), 'INVALID_PROGRAM', 'Specify a program and string arguments.');
  requireValue(name === undefined || typeof name === 'string' && name.trim().length > 0 &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name),
  'INVALID_NAME', 'Specify a nonempty session name that is not a session ID.');
  requireValue(!name || ![...sessions.values(), ...starting].some(session => session.name === name),
    'NAME_EXISTS', 'A session with that name already exists.');
  validateSize(cols, rows);
  const envRecipient = Object.keys(params.envRefs).length ? principalId : null;
  requireValue(!captureOutput || !envRecipient,
    'PRIVATE_SESSION', 'Output capture cannot be combined with private environment references.');
  const env = childEnvironment(params, principalId);
  const session = new TerminalSession({ name, program, cols, rows, envRecipient, captureOutput, holdOnExit });
  // Explicit creation labels are never inferred from arguments or emitted
  // in normal session info, snapshots, events, or journals.
  const creationContext = params.creationContext;
  if (!envRecipient && (creationContext?.target || creationContext?.remoteTask)) session.creationContext = creationContext;
  // Capture the authenticated creator once, independently of subsequent leases.
  const { displayName, role } = context.access;
  session.createdBy = { principalId, displayName, role };
  starting.add(session);
  const record = key ? { digest } : null;
  const pending = startSession(context, session, { args, cwd, env, cols, rows }, params.operationId, record);
  if (record) {
    record.pending = pending;
    creations.set(key, record);
  }
  let id;
  try {
    id = await pending;
  } catch (error) {
    // Definite spawn failures leave no session. Secret references consumed
    // by the attempted start remain consumed. An uncertain start or one
    // already registered must never be launched again on an immediate retry.
    if (record && !record.sessionId) {
      if (error.code === 'STATE_UNKNOWN') {
        record.unknown = true;
        record.expires = performance.now() + creationRetentionMs;
      } else creations.delete(key);
    }
    throw error;
  } finally {
    if (record) delete record.pending;
  }
  return finishCreation(context, id, attachOptions, record);
}

async function startSession(context, session, options, operationId, record) {
  try {
    const recovery = graceMs && !session.envRecipient ? {
      root: runtimeDirectory, session: session.id, ownerPid: process.pid,
      brokerInstanceId: identity.brokerInstanceId, milliseconds: graceMs,
    } : undefined;
    await session.start({ ...options, recovery });
  } catch (error) {
    session.dispose();
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('SPAWN_FAILED', 'Could not start the requested terminal program.');
  } finally {
    starting.delete(session);
  }
  if (record) {
    record.sessionId = session.id;
    session.creation = record;
  }
  const { principalId } = context.access;
  // Startup was submitted under this credential. A normal disconnect may
  // lose its reply; rotation or revocation must not extend the live grant.
  if (currentGrant(context) && context.access.sessions !== '*') context.access.sessions.push(session.id);
  registerSession(session, principalId);
  audit.connected(context, session);
  if (session.envRecipient) session.decision('secret-use', principalId, 'accepted', { operationId });
  return session.id;
}

function registerSession(session, principalId) {
  sessions.set(session.id, session);
  session.on('state', (transition, view) => lifecycle(session, transition, view));
  audit.watch(session);
  lifecycle(session, 'created', null, principalId);
  const retain = () => {
    cleanSessionSettings(session);
    lifecycle(session, session.status);
    endViews(session, { keepManual: !session.closeRequested, keepAll: session.shouldHoldOnExit() });
    retained.add(session);
    if (retained.size > health.limits.retainedSessions) forget(retained.values().next().value);
  };
  // Native exit and the last screen flush can both precede registration.
  if (session.ended) lifecycle(session, 'closing');
  if (active(session)) session.once('end', retain);
  else retain();
}

async function adoptSurvivor() {
  const { terminal, ended, sourceSession, sourceInstance, claimBy, deadline } = survivor;
  requireValue(!ended() && performance.now() < deadline, 'RECOVERY_UNAVAILABLE', 'The recovery window ended.');
  const session = new TerminalSession({ name: 'recovered-' + sourceSession.slice(0, 8),
    program: 'retained-pty', cols: terminal.cols, rows: terminal.rows });
  await session.adopt(terminal);
  requireValue(!session.ended && !ended() && performance.now() < deadline,
    'RECOVERY_UNAVAILABLE', 'The recovery window ended.');
  registerSession(session, null);
  // The helper holds only this PTY. An unclaimed console has a bounded
  // lifetime even when its original owner exited without cleanup.
  const expire = setTimeout(async () => {
    stopping = true;
    if (!await survivor.terminate()) {
      console.error('Unclaimed PTY closure was not confirmed.');
      process.exitCode = 1;
    }
    await shutdown();
  }, Math.max(1, Math.ceil(deadline - performance.now())));
  session.on('state', (transition, view) => {
    if (transition === 'attached' && performance.now() < deadline && view.context?.access.role === 'control' &&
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

function boundViewer(context, viewId) {
  requireValue(context.viewer, 'NOT_ATTACHED', 'Attach to a session first.');
  requireValue(context.viewer.viewId === viewId, 'VIEW_NOT_FOUND', 'No such attached view.');
  return context.viewer;
}

function attachedViewer(context, viewId) {
  const view = boundViewer(context, viewId);
  requireValue(view.state === 'attached', 'VIEW_NOT_READY', 'Finish the viewer handshake before interacting.');
  return view;
}

// A launch can bind a control login to a read-only view. The display
// restriction is enforced on the broker as well as the renderer.
function interactiveViewer(context, viewId) {
  const view = attachedViewer(context, viewId);
  view.session.ensureRunning();
  requireValue(!view.readOnly, 'FORBIDDEN', 'A read-only view cannot submit human input or change control.');
  return view;
}

// Check live ownership at the broker even if the viewer has a stale frame.
// The explicit human-takeover action remains available under either policy.
function implicitWriter(context, viewId) {
  const view = interactiveViewer(context, viewId);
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
        .map(session => ({ ...session.info(), ...listViews(context, session),
          createdBy: session.createdBy ?? null,
          ...(params.creationContext && allowed(context, 'read') && !session.isPrivate() &&
            session.creationContext && { creationContext: session.creationContext }),
          ...(params.details && { captureOutput: Boolean(session.output),
            recoveryMs: session.status === 'running' ? session.recoveryMs : 0 }) }));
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
      // A wait can outlive its writer. Only a read started and completed
      // under the same lease can acknowledge a handoff.
      const reader = allowed(context, 'input') && !session.input.writing ? session.control : null;
      const result = await session.disclose(context, () =>
        method === 'snapshot' ? session.snapshot(params) : session.waitFor(params, context.abort.signal));
      revalidate(session);
      if (reader) session.observed(principalId, reader, params.conversationId);
      return result;
    }
    case 'acquire': {
      const session = sessionFor(params.session);
      if (session.envRecipient) session.requireDisclosure(context);
      const agent = agentLabel(context, params.agent);
      if (!params.includeSnapshot) return session.acquire(agent, principalId, params.ttlMs, params.conversationId);

      // Drain pending output first. Publish the lease and its screen together,
      // with no await in which a takeover could make one of them stale.
      const writing = session.input.writing;
      await session.disclose(context, () => session.pending);
      revalidate(session);
      session.requireDisclosure(context);
      const acquired = session.acquire(agent, principalId, params.ttlMs, params.conversationId);
      const snapshot = session.readSnapshot({ history: params.history });
      if (!writing && allowed(context, 'input')) session.observed(principalId, session.control, params.conversationId);
      return { ...acquired, snapshot };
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
      return openView(context, session, params);
    }
    case 'focus':
      return focusView(params.viewId);
    case 'close-view':
      return closeView(params.viewId);
    case 'attach':
      return attachViewer(context, sessionFor(params.session), params);
    case 'view-ready':
      return viewerReady(boundViewer(context, params.viewId));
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
      return interactiveViewer(context, params.viewId).session.takeover(principalId, params.viewId);
    case 'human-grant': {
      const { session } = interactiveViewer(context, params.viewId);
      return session.grant(principalId, params.viewId, () => revalidate(session));
    }
    case 'resize': {
      const view = attachedViewer(context, params.viewId);
      view.session.requireDisclosure(context, params.viewId);
      return resizeViewer(view, params);
    }
    case 'detach':
      boundViewer(context, params.viewId);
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
      session.decision('close', principalId, 'accepted', { conversationId: params.conversationId });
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
            session.decision(action, context.access.principalId, 'rejected',
              { reason: error.code, viewId: params.viewId, conversationId: params.conversationId });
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
    recordEndpoint();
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
  // A failed promotion has no other owner to close this native handle.
  if (survivor && !await survivor.terminate()) console.error('Recovered PTY closure was not confirmed.');
  if (server.listening) await new Promise(resolve => server.close(resolve));
  if (claimed) await releaseRuntime().catch(() => console.error('Runtime cleanup failed.'));
  const occupied = error.code === 'BROKER_RUNNING' || error.code === 'EADDRINUSE';
  if (!occupied || health.launch === 'foreground') {
    console.error('Could not start the local bridge:', error.code || error.name,
      error instanceof BridgeError ? error.message : 'Check local IPC and the private runtime.');
  }
  process.exit(occupied ? 2 : 1);
}
