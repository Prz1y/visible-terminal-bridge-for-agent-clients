import { randomUUID } from 'node:crypto';
import { BridgeError, requireValue } from './errors.js';
import { allowed, currentGrant, visibleSession, visibleView } from './access.js';
import { viewAttachTimeoutMs } from './protocol.js';
import { validateSize } from './session.js';
import { autoTakeover } from './viewer-input.js';
import { launch, windowOperation } from './windows-terminal.js';

// Records survive disconnect for inspection. Only connected peers participate
// in primary-view election, in handshake order (independent of launch order).
const records = new Map();
const connected = new Set();
// Only bridge-launched windows retained by the opt-in exit policy enter
// this FIFO. A manual viewer and a live session keep their existing limit.
const heldViews = new Set();
const ended = session => session.status === 'exited' || session.status === 'lost';
const active = view => view.state === 'opening' || view.state === 'attached';
const readOnly = view => view.readOnly || ended(view.session);

function primary(session) {
  if (session.status !== 'running') return;
  return [...connected].find(view => view.session === session && !view.readOnly && allowed(view.context, 'resize'));
}

function describe(view) {
  return {
    viewId: view.viewId, sessionId: view.session.id, ownerId: view.ownerId, kind: view.kind, state: view.state,
    primary: primary(view.session) === view, readOnly: readOnly(view), viewerPid: view.viewerPid ?? null,
    windowId: view.windowId, windowHandle: view.identity?.hwnd, windowPid: view.identity?.pid,
    reason: view.reason,
  };
}

export function listViews(context, session) {
  const views = [...records.values()].filter(view => view.session === session && visibleView(context, view)).map(describe);
  return { viewerCount: views.filter(view => view.state === 'attached').length, views };
}

function makeHeldRoom(limit, host) {
  while (heldViews.size >= limit) {
    const oldest = [...heldViews].find(view => view !== host &&
      ![...records.values()].some(opening => opening.state === 'opening' && opening.host === view));
    if (!oldest) return false;
    disconnect(oldest, 'HELD_VIEW_LIMIT');
  }
  return true;
}

function record(context, session, kind, readOnly, automatic, host, timeoutMs = viewAttachTimeoutMs) {
  const count = [...records.values()].filter(view => view.session === session && active(view)).length;
  requireValue(count < context.limits.activeViews, 'VIEW_LIMIT', 'Active view capacity reached for this session.');
  const hold = ended(session) && kind !== 'manual';
  requireValue(!hold || makeHeldRoom(context.limits.retainedViews, host),
    'HELD_VIEW_LIMIT', 'Held view capacity reached. Close another retained window first.');
  const view = { viewId: randomUUID(), ownerId: context.access.principalId, session, kind, readOnly, autoTakeover: automatic, state: 'opening',
    retention: context.limits.retainedViews };
  records.set(view.viewId, view);
  if (hold) heldViews.add(view);
  view.timer = setTimeout(() => {
    if (view.state === 'opening') disconnect(view, 'ATTACH_TIMEOUT');
  }, timeoutMs);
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
  delete view.host;
  view.resolve?.(openResult(view));
  delete view.resolve;
  delete view.opening;
}

function attached(view) {
  view.state = 'attached';
  settle(view);
  view.session.emit('state', 'attached', view);
}

function requireOpenAccess(context, session) {
  requireValue(!context.abort.signal.aborted && !context.peer.socket.destroyed,
    'DISCONNECTED', 'The client disconnected before launching a view.');
  requireValue(currentGrant(context) && allowed(context, 'open'), 'FORBIDDEN', 'This credential is no longer authorized to open a view.');
  requireValue(!session.disposed, 'SESSION_NOT_FOUND', 'No such terminal session.');
  requireValue(visibleSession(context, session.id), 'FORBIDDEN', 'This session is outside the grant.');
  session.requireDisclosure(context);
}

function waitForEnd(session, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      session.off('end', complete);
      session.off('dispose', complete);
      signal.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve();
    };
    const complete = () => finish();
    const cancel = () => finish(new BridgeError('DISCONNECTED', 'The client disconnected before launching a view.'));
    const timer = setTimeout(() => finish(new BridgeError('ATTACH_TIMEOUT', 'The final screen did not settle in time.')), timeoutMs);
    session.once('end', complete);
    session.once('dispose', complete);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    else if (session.status !== 'closing' || session.disposed) complete();
  });
}

export async function openView(context, session, { tabOf, requestId = 'default', readOnly: requestedReadOnly = false, autoTakeover: requested }) {
  const deadline = performance.now() + viewAttachTimeoutMs;
  requireOpenAccess(context, session);
  if (session.status === 'closing' && session.ended && !session.closeRequested && session.holdOnExit !== 'never') {
    await waitForEnd(session, context.abort.signal, viewAttachTimeoutMs);
    requireOpenAccess(context, session);
  }
  const holding = ended(session) && session.shouldHoldOnExit();
  if (!holding) session.ensureRunning();
  requireValue(typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 128,
    'INVALID_REQUEST_ID', 'Use a nonempty request ID of at most 128 characters.');
  const host = tabOf === undefined ? null : findView(tabOf.toLowerCase());
  requireValue(!host || visibleView(context, host), 'FORBIDDEN', 'This view is outside the grant.');
  requireValue(!host || host.state === 'attached' && !!host.windowId,
    'INVALID_HOST', 'Target an attached bridge-launched window or tab.');
  const kind = host ? 'tab' : 'window';
  const restricted = requestedReadOnly || holding;
  const automatic = restricted || (autoTakeover() && requested !== false);
  for (const view of records.values()) {
    if (view.session === session && visibleView(context, view) && view.kind === kind && view.requestId === requestId &&
        readOnly(view) === restricted && (holding || view.autoTakeover === automatic) && (!host || host.windowId === view.windowId)) {
      if (view.state === 'opening') return view.opening;
      if (view.state === 'attached') return openResult(view);
    }
  }
  const remaining = Math.ceil(deadline - performance.now());
  requireValue(remaining > 0, 'ATTACH_TIMEOUT', 'The visible terminal viewer did not attach in time.');
  const view = record(context, session, kind, restricted, automatic, host, remaining);
  view.requestId = requestId;
  view.windowId = host?.windowId || `vtb-${view.viewId}`;
  view.expectedHandle = host?.identity?.hwnd;
  view.host = host;
  // A normal read-only launch authenticates as an observer. The local
  // operator can view recipient-restricted output with a control login,
  // but the broker still binds the requested read-only interaction policy.
  view.observer = restricted && !session.envRecipient;
  const opening = new Promise(resolve => { view.resolve = resolve; });
  view.opening = opening;
  const fail = reason => {
    if (view.state === 'opening') disconnect(view, reason);
  };
  try {
    requireOpenAccess(context, session);
    launch(view, fail);
  } catch (error) {
    fail(error instanceof BridgeError ? error.code : 'LAUNCH_FAILED');
  }
  return opening;
}

function disconnect(view, reason) {
  const { session, context, listeners } = view;
  const wasPrimary = primary(session) === view;
  heldViews.delete(view);
  if (context) {
    context.viewer = null;
    if (reason) context.notify(view, 'detach', { reason });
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
    if (active(view)) {
      // Interactive privacy has no post-exit disclosure context. Shut its
      // viewer down along with the other masked views.
      if (!forget && !session.privateView && (keepAll || keepManual && view.kind === 'manual')) {
        if (view.kind === 'manual' || heldViews.has(view)) continue;
        if (makeHeldRoom(view.retention)) {
          heldViews.add(view);
          continue;
        }
        disconnect(view, 'HELD_VIEW_LIMIT');
      } else {
        disconnect(view, session.status === 'lost' ? 'SESSION_LOST' : 'SESSION_EXITED');
      }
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
  const observer = !allowed(context, 'human-input');
  const restricted = observer || ended(session);
  // A Windows Terminal process may start with a fresh environment. Its
  // authenticated pending view carries the policy selected at open time.
  const view = viewId === undefined
    ? record(context, session, 'manual', restricted, restricted || (autoTakeover() && requested !== false))
    : findView(viewId);
  requireValue(view.session === session && view.state === 'opening' && !view.context,
    'INVALID_VIEW', 'The view launch is stale, already bound or for a different session.');
  requireValue(!viewId || view.observer === observer && (!observer || context.access.role === 'observer'),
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
      if (primary(session) === view && session.status === 'running') {
        try {
          await session.resize(cols, rows);
        } catch (error) {
          // A naturally ending PTY can overtake a queued resize. A retained
          // viewer can still display the final screen without that resize.
          if (!(session.ended && !session.closeRequested &&
              (view.kind === 'manual' || session.holdOnExit !== 'never'))) throw error;
        }
      }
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
      ...(readOnly(view) && { readOnly: true }), ...(!view.autoTakeover && { autoTakeover: false }) };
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
    if ((view.host && view.host.state !== 'attached') ||
        (identity.hwnd && view.expectedHandle && identity.hwnd !== view.expectedHandle)) {
      disconnect(view, 'TAB_HOST_CHANGED');
      return describe(view);
    }
  }
  attached(view);
  return describe(view);
}

export async function resizeViewer(view, { cols, rows }) {
  view.session.ensureRunning();
  requireValue(!readOnly(view), 'FORBIDDEN', 'A read-only view cannot resize the shared terminal.');
  validateSize(cols, rows);
  Object.assign(view, { cols, rows });
  if (primary(view.session) === view && view.session.status === 'running') {
    await view.session.resize(cols, rows);
  }
  return view.session.info().size;
}
