import { randomUUID } from 'node:crypto';
import { requireValue } from './errors.js';
import { allowed, visibleView } from './access.js';
import { validateSize } from './session.js';
import { launch, windowOperation } from './windows-terminal.js';

// Records survive disconnect for inspection. Only connected peers participate
// in primary-view election, in handshake order (independent of launch order).
const records = new Map();
const connected = new Set();

function primary(session) {
  return [...connected].find(view => view.session === session && allowed(view.context, 'resize'));
}

function describe(view) {
  return {
    viewId: view.viewId, sessionId: view.session.id, ownerId: view.ownerId, kind: view.kind, state: view.state,
    primary: primary(view.session) === view, viewerPid: view.viewerPid ?? null,
    windowId: view.windowId, windowHandle: view.identity?.hwnd, windowPid: view.identity?.pid,
    reason: view.reason,
  };
}

export function listViews(context, session) {
  const views = [...records.values()].filter(view => view.session === session && visibleView(context, view)).map(describe);
  return { viewerCount: views.filter(view => view.state === 'attached').length, views };
}

function record(context, session, kind) {
  const view = { viewId: randomUUID(), ownerId: context.access.principalId, session, kind, state: 'opening' };
  records.set(view.viewId, view);
  return view;
}

export function findView(viewId) {
  const view = records.get(viewId);
  requireValue(view, 'VIEW_NOT_FOUND', 'No such view.');
  return view;
}

function settle(view) {
  clearTimeout(view.timer);
  view.resolve?.(describe(view));
  delete view.resolve;
  delete view.opening;
}

export function openView(context, session, { tabOf, requestId = 'default' }) {
  session.ensureRunning();
  requireValue(typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 128,
    'INVALID_REQUEST_ID', 'Use a nonempty request ID of at most 128 characters.');
  const host = tabOf === undefined ? null : findView(tabOf);
  requireValue(!host || host.state === 'attached' && host.windowId,
    'INVALID_HOST', 'Target an attached bridge-launched window or tab.');
  const kind = host ? 'tab' : 'window';
  for (const view of records.values()) {
    if (view.session === session && visibleView(context, view) && view.kind === kind && view.requestId === requestId &&
        (!host || host.windowId === view.windowId)) {
      if (view.state === 'opening') return view.opening;
      if (view.state === 'attached') return describe(view);
    }
  }
  const view = record(context, session, kind);
  view.requestId = requestId;
  view.windowId = host?.windowId || `vtb-${view.viewId}`;
  view.expectedHandle = host?.identity?.hwnd;
  const opening = new Promise(resolve => { view.resolve = resolve; });
  view.opening = opening;
  const fail = reason => {
    if (view.state === 'opening') disconnect(view, reason);
  };
  view.timer = setTimeout(() => fail('ATTACH_TIMEOUT'), 12000);
  try {
    launch(view, fail);
  } catch {
    fail('LAUNCH_FAILED');
  }
  return opening;
}

function disconnect(view, reason) {
  const { session, context, listeners } = view;
  const wasPrimary = primary(session) === view;
  if (context) {
    context.viewer = null;
    if (reason) context.notify(view, 'detach');
    for (const [event, listener] of Object.entries(listeners)) session.off(event, listener);
    connected.delete(view);
    delete view.context;
    delete view.listeners;
  }
  view.state = view.state === 'opening' ? 'failed' : 'disconnected';
  view.reason = reason || 'DISCONNECTED';
  settle(view);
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

export function endViews(session, { forget = false, keepManual = false } = {}) {
  for (const view of records.values()) {
    if (view.session !== session || keepManual && view.kind === 'manual') continue;
    if (view.state === 'attached' || view.state === 'opening') disconnect(view, 'SESSION_EXITED');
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

export async function attachViewer(context, session, { viewId, viewerPid, cols, rows }) {
  requireValue(!context.viewer, 'ALREADY_ATTACHED', 'This viewer is already attached.');
  validateSize(cols, rows);
  const view = viewId === undefined ? record(context, session, 'manual') : findView(viewId);
  requireValue(view.session === session && view.state === 'opening' && !view.context,
    'INVALID_VIEW', 'The view launch is stale, already bound or for a different session.');
  const listeners = {
    frame: frame => context.notify(view, 'frame', { frame }),
    control: control => context.notify(view, 'control', { control }),
    exit: info => context.notify(view, 'exit', { info }),
    lost: info => context.notify(view, 'lost', { info }),
  };
  Object.assign(view, { cols, rows, viewerPid, context, listeners });
  context.viewer = view;
  connected.add(view);
  try {
    if (primary(session) === view && session.status === 'running') await session.resize(cols, rows);
    requireValue(context.viewer === view, 'DISCONNECTED', 'The viewer disconnected.');
    for (const [event, listener] of Object.entries(listeners)) session.on(event, listener);
    const frame = await session.currentFrame();
    // Older manual attach clients have no rendering acknowledgement.
    if (viewerPid === undefined && !viewId) view.state = 'attached';
    return { frame, primary: primary(session) === view, viewId: view.viewId };
  } catch (error) {
    detachViewer(context);
    throw error;
  }
}

export async function viewerReady(view) {
  requireValue(view.state === 'opening', 'ALREADY_ATTACHED', 'This view is already attached.');
  if (view.windowId) {
    const identity = await windowOperation(view);
    if (view.state !== 'opening') return describe(view);
    if (identity.hwnd) view.identity = identity;
    if (identity.hwnd && view.expectedHandle && identity.hwnd !== view.expectedHandle) {
      disconnect(view, 'TAB_HOST_CHANGED');
      return describe(view);
    }
  }
  view.state = 'attached';
  settle(view);
  return describe(view);
}

export async function resizeViewer(view, { cols, rows }) {
  validateSize(cols, rows);
  Object.assign(view, { cols, rows });
  if (primary(view.session) === view && view.session.status === 'running') {
    await view.session.resize(cols, rows);
  }
  return view.session.info().size;
}
