import { randomUUID } from 'node:crypto';
import { BridgeError, requireValue } from './errors.js';
import { allowed, visibleView } from './access.js';
import { validateSize } from './session.js';
import { autoTakeover } from './viewer-input.js';
import { launch, windowOperation } from './windows-terminal.js';

// Records survive disconnect for inspection. Only connected peers participate
// in primary-view election, in handshake order (independent of launch order).
const records = new Map();
const connected = new Set();
// FIFO queue of active/opening views held open on exited or lost sessions.
const heldExitedViews = new Set();

function primary(session) {
  return [...connected].find(view => view.session === session && !view.readOnly && allowed(view.context, 'resize'));
}

function describe(view) {
  return {
    viewId: view.viewId, sessionId: view.session.id, ownerId: view.ownerId, kind: view.kind, state: view.state,
    primary: primary(view.session) === view, readOnly: view.readOnly, viewerPid: view.viewerPid ?? null,
    windowId: view.windowId, windowHandle: view.identity?.hwnd, windowPid: view.identity?.pid,
    reason: view.reason,
  };
}

export function listViews(context, session) {
  const views = [...records.values()].filter(view => view.session === session && visibleView(context, view)).map(describe);
  return { viewerCount: views.filter(view => view.state === 'attached').length, views };
}

function trackHeldView(view) {
  heldExitedViews.add(view);
  const maxHeld = view.activeLimit ?? 16;
  while (heldExitedViews.size > maxHeld) {
    const oldest = heldExitedViews.values().next().value;
    if (oldest === view) break;
    disconnect(oldest, 'HELD_VIEW_LIMIT');
  }
}

function record(context, session, kind, readOnly, automatic) {
  const isActive = view => view.state === 'opening' || view.state === 'attached';
  const sessionActive = () => [...records.values()].filter(view => view.session === session && isActive(view));
  const totalActive = () => [...records.values()].filter(isActive).length;
  const isExitedSession = session.status === 'exited' || session.status === 'lost';
  // Never let held exited views starve live sessions or exceed the held cap.
  if (isExitedSession) {
    while (heldExitedViews.size >= context.limits.activeViews) {
      const oldest = heldExitedViews.values().next().value;
      if (!oldest) break;
      disconnect(oldest, 'HELD_VIEW_LIMIT');
    }
  } else {
    while (totalActive() >= context.limits.activeViews && heldExitedViews.size > 0) {
      const oldest = heldExitedViews.values().next().value;
      if (!oldest) break;
      disconnect(oldest, 'HELD_VIEW_LIMIT');
    }
  }
  while (sessionActive().length >= context.limits.activeViews) {
    const oldestOnSession = [...heldExitedViews].find(view => view.session === session);
    if (!oldestOnSession) break;
    disconnect(oldestOnSession, 'HELD_VIEW_LIMIT');
  }
  requireValue(sessionActive().length < context.limits.activeViews, 'VIEW_LIMIT', 'Active view capacity reached for this session.');
  const view = { viewId: randomUUID(), ownerId: context.access.principalId, session, kind, readOnly, autoTakeover: automatic, state: 'opening',
    retention: context.limits.retainedViews, activeLimit: context.limits.activeViews };
  records.set(view.viewId, view);
  if (isExitedSession) heldExitedViews.add(view);
  view.timer = setTimeout(() => {
    if (view.state === 'opening') disconnect(view, 'ATTACH_TIMEOUT');
  }, 12000);
  return view;
}

export function findView(viewId) {
  const view = records.get(viewId);
  requireValue(view, 'VIEW_NOT_FOUND', 'No such view.');
  return view;
}

// Only the open/attach handshake needs the setting.
function openResult(view) {
  const result = describe(view);
  if (!view.autoTakeover) result.autoTakeover = false;
  return result;
}

function settle(view) {
  clearTimeout(view.timer);
  delete view.awaitingReady;
  delete view.identifying;
  view.resolve?.(openResult(view));
  delete view.resolve;
  delete view.opening;
}

function attached(view) {
  view.state = 'attached';
  settle(view);
  view.session.emit('state', 'attached', view);
}

export async function openView(context, session, { tabOf, requestId = 'default', readOnly = false, autoTakeover: requested }, launcher = launch) {
  if (session.status === 'closing' && session.ended && !session.closeRequested && session.holdOnExit !== 'never') {
    await new Promise(resolve => {
      const done = () => {
        session.off('end', done);
        session.off('dispose', done);
        resolve();
      };
      session.once('end', done);
      session.once('dispose', done);
      if (session.status !== 'closing' || session.disposed) done();
    });
  }
  const holdingExited = session.status !== 'running' && !session.closeRequested && session.shouldHoldOnExit();
  if (!holdingExited) session.ensureRunning();
  requireValue(!session.disposed, 'SESSION_NOT_FOUND', 'No such terminal session.');
  requireValue(typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 128,
    'INVALID_REQUEST_ID', 'Use a nonempty request ID of at most 128 characters.');
  const host = tabOf === undefined ? null : findView(tabOf);
  requireValue(!host || host.state === 'attached' && host.windowId,
    'INVALID_HOST', 'Target an attached bridge-launched window or tab.');
  const kind = host ? 'tab' : 'window';
  const effectiveReadOnly = readOnly || (holdingExited && !session.envRecipient);
  const automatic = effectiveReadOnly || (autoTakeover() && requested !== false);
  for (const view of records.values()) {
    if (view.session === session && visibleView(context, view) && view.kind === kind && view.requestId === requestId &&
        view.readOnly === effectiveReadOnly && view.autoTakeover === automatic && (!host || host.windowId === view.windowId)) {
      if (view.state === 'opening') return view.opening;
      if (view.state === 'attached') return openResult(view);
    }
  }
  const view = record(context, session, kind, effectiveReadOnly, automatic);
  view.requestId = requestId;
  view.windowId = host?.windowId || `vtb-${view.viewId}`;
  view.expectedHandle = host?.identity?.hwnd;
  const opening = new Promise(resolve => { view.resolve = resolve; });
  view.opening = opening;
  const fail = reason => {
    if (view.state === 'opening') disconnect(view, reason);
  };
  try {
    launcher(view, fail);
  } catch {
    fail('LAUNCH_FAILED');
  }
  return opening;
}

function disconnect(view, reason) {
  const { session, context, listeners } = view;
  const wasPrimary = primary(session) === view;
  heldExitedViews.delete(view);
  if (context) {
    context.viewer = null;
    if (reason) context.notify(view, 'detach');
    for (const [event, listener] of Object.entries(listeners)) session.off(event, listener);
    connected.delete(view);
    view.cancelAttach?.();
    delete view.context;
    delete view.listeners;
  }
  view.state = view.state === 'opening' ? 'failed' : 'disconnected';
  view.reason = reason || 'DISCONNECTED';
  settle(view);
  session.emit('state', view.state === 'failed' ? 'view-failed' : 'detached', view);
  // Retain completed views by disconnect order. Opening or attached views
  // never enter this queue.
  session.pastViews ??= [];
  session.pastViews.push(view.viewId);
  if (session.pastViews.length > view.retention) records.delete(session.pastViews.shift());
  const successor = wasPrimary && primary(session);
  if (successor && session.status === 'running') {
    session.resize(successor.cols, successor.rows).catch(() => {});
  }
}

export function detachViewer(context) {
  if (context.viewer) disconnect(context.viewer);
}

export function closeView(viewId) {
  const view = findView(viewId);
  if (view.state === 'attached' || view.state === 'opening') disconnect(view, 'VIEW_CLOSED');
  return describe(view);
}

export function endViews(session, { forget = false, keepManual = false, keepAll = false } = {}) {
  for (const view of [...records.values()]) {
    if (view.session !== session) continue;
    const activeView = view.state === 'attached' || view.state === 'opening';
    if (!forget && activeView && (keepAll || keepManual && view.kind === 'manual')) {
      trackHeldView(view);
      continue;
    }
    if (activeView) {
      disconnect(view, session.status === 'lost' ? 'SESSION_LOST' : 'SESSION_EXITED');
    }
    if (forget) records.delete(view.viewId);
  }
}

export async function focusView(viewId) {
  const view = findView(viewId);
  requireValue(view.state === 'attached', 'NOT_ATTACHED', 'This view is not attached.');
  if (!view.windowId) return { viewId, focused: false, reason: 'unsupported-host' };
  const result = await windowOperation(view, true);
  if (view.state !== 'attached') return { viewId, focused: false, reason: 'disconnected' };
  return { viewId, ...result };
}

export async function attachViewer(context, session, { viewId, viewerPid, cols, rows, autoTakeover: requested }) {
  requireValue(!context.viewer, 'ALREADY_ATTACHED', 'This viewer is already attached.');
  validateSize(cols, rows);
  const readOnly = !allowed(context, 'human-input');
  // A Windows Terminal process may start with a fresh environment. Its
  // authenticated pending view carries the policy selected at open time.
  const view = viewId === undefined
    ? record(context, session, 'manual', readOnly, readOnly || (autoTakeover() && requested !== false))
    : findView(viewId);
  requireValue(view.session === session && view.state === 'opening' && !view.context,
    'INVALID_VIEW', 'The view launch is stale, already bound or for a different session.');
  requireValue(view.readOnly === readOnly && (!viewId || !readOnly || context.access.role === 'observer'),
    'FORBIDDEN', 'The viewer must use the access mode selected at launch.');
  const listeners = {
    frame: frame => {
      if (session.canDisclose(context, view.viewId)) context.notify(view, 'frame', { frame });
    },
    control: control => context.notify(view, 'control', { control }),
    exit: info => context.notify(view, 'exit', { info }),
    lost: info => context.notify(view, 'lost', { info }),
  };
  Object.assign(view, { cols, rows, viewerPid, context, listeners, principalId: context.access.principalId });
  context.viewer = view;
  connected.add(view);
  try {
    const disclose = session.authorizeViewer(context, view.viewId);
    const canceled = new Promise((_, reject) => {
      view.cancelAttach = () => reject(new BridgeError('DISCONNECTED', 'The viewer disconnected during attachment.'));
    });
    async function initialFrame() {
      if (primary(session) === view && session.status === 'running') await session.resize(cols, rows);
      requireValue(context.viewer === view, 'DISCONNECTED', 'The viewer disconnected.');
      return session.currentFrame();
    }
    // Closing or timing out a view releases the attach request immediately.
    // Work already serialized on the session may still complete afterward.
    const initial = await Promise.race([initialFrame(), canceled]);
    requireValue(context.viewer === view, 'DISCONNECTED', 'The viewer disconnected.');
    const frame = disclose(initial);
    for (const [event, listener] of Object.entries(listeners)) session.on(event, listener);
    view.awaitingReady = true;
    // Older manual attach clients have no rendering acknowledgement.
    if (viewerPid === undefined && !viewId) attached(view);
    return { frame, primary: primary(session) === view, viewId: view.viewId,
      ...(!view.autoTakeover && { autoTakeover: false }) };
  } catch (error) {
    if (context.viewer === view) disconnect(view, error instanceof BridgeError ? error.code : 'ATTACH_FAILED');
    throw error;
  } finally {
    delete view.cancelAttach;
  }
}

export async function viewerReady(view) {
  requireValue(view.state === 'opening', 'ALREADY_ATTACHED', 'This view is already attached.');
  requireValue(view.awaitingReady, 'VIEW_NOT_READY', 'The initial frame is still being prepared.');
  if (view.windowId) {
    const identity = await (view.identifying ??= windowOperation(view));
    if (view.state !== 'opening') return describe(view);
    if (identity.hwnd) view.identity = identity;
    if (identity.hwnd && view.expectedHandle && identity.hwnd !== view.expectedHandle) {
      disconnect(view, 'TAB_HOST_CHANGED');
      return describe(view);
    }
  }
  attached(view);
  return describe(view);
}

export async function resizeViewer(view, { cols, rows }) {
  requireValue(!view.readOnly, 'FORBIDDEN', 'A read-only view cannot resize the shared terminal.');
  validateSize(cols, rows);
  Object.assign(view, { cols, rows });
  if (primary(view.session) === view && view.session.status === 'running') {
    await view.session.resize(cols, rows);
  }
  return view.session.info().size;
}
