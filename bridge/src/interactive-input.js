// Optional local adapter behavior. Every byte still goes through the normal
// input RPC, with an explicit lease, generation, operation and screen guard.
import { createHash } from 'node:crypto';
import { requireValue } from './errors.js';
import { uuid } from './protocol.js';
import { compactResult } from './compact.js';

const sensitivePrompt = /password|passphrase|\bpin\b|verification code|one.time code|密码|口令|验证码/iu;
const active = new Set();
const uncertain = new Set(['DISCONNECTED', 'REQUEST_TIMEOUT', 'STATE_UNKNOWN', 'PRIVATE_SESSION', 'STALE_INSTANCE']);

function cursorLine(screen, wrapped = screen.grid?.map(row => row.wrapped)) {
  let row = screen.cursor.row;
  let text = screen.lines[row] ?? '';
  if (typeof wrapped?.[row] !== 'boolean') return null;
  while (wrapped?.[row]) {
    if (row === 0) return null;
    text = (screen.lines[--row] ?? '') + text;
    if (typeof wrapped[row] !== 'boolean') return null;
  }
  return text.trimEnd();
}

function holdsLease(screen, input, principalId) {
  return !screen.private && !screen.control.private && screen.control.owner === 'agent' &&
    screen.control.principalId === principalId && screen.control.generation === input.generation;
}

function checkScreen(screen, params, principalId) {
  requireValue(screen.status === 'running' && screen.buffer === 'normal',
    'SESSION_NOT_READY', 'Inspect the running shell before using an assisted input.');
  requireValue(!screen.private && !screen.control.private, 'PRIVATE_SESSION', 'Private sessions require manual interaction.');
  requireValue(holdsLease(screen, params, principalId), 'LEASE_REVOKED', 'The controller changed. Inspect the session.');
  requireValue(screen.revision === params.expectRevision, 'SCREEN_CHANGED', 'Inspect the new screen before sending input.');
  const prompt = cursorLine(screen);
  requireValue(prompt !== null && !sensitivePrompt.test(prompt), 'PRIVATE_INPUT_REQUIRED', 'Leave private prompts to a human.');
}

// Keep a passive subscription until the operation has finished reading its
// receipt. It does not acknowledge SCREEN_REQUIRED. Control changes can
// invalidate an otherwise valid input observation while local logs are read.
async function watch(client, input, guided) {
  const guard = {};
  let subscriptionId;
  // Retain only wrap flags and their revision, not observed terminal text.
  // The input receipt supplies the text against which a prompt is checked.
  const updateWrap = snapshot => {
    if (snapshot.grid) {
      guard.wrap = { revision: snapshot.revision, rows: snapshot.grid.map(row => row.wrapped) };
    } else if (snapshot.incremental && guard.wrap?.revision === snapshot.baseRevision) {
      const rows = guard.wrap.rows.slice(snapshot.scrollUp ?? 0);
      rows.length = snapshot.size.rows;
      for (const { row, cells } of snapshot.changes) rows[row] = cells.wrapped;
      guard.wrap = { revision: snapshot.revision, rows };
    } else guard.wrap = undefined;
  };
  const onEvent = event => {
    if (event.event !== 'screen' || event.sessionId !== input.session.toLowerCase() ||
        (subscriptionId && event.subscriptionId !== subscriptionId)) return;
    if (event.kind === 'privacy' || !holdsLease(event.info, input, client.hello.access.principalId)) {
      guard.stopped ??= 'handoff';
    }
    if (guided && event.snapshot) updateWrap(event.snapshot);
  };
  const onClose = () => { guard.stopped ??= 'disconnected'; };
  const close = async () => {
    try {
      if (subscriptionId && !client.peer.socket.destroyed && !client.timedOut) {
        await client.request('unsubscribe', { subscriptionId });
      } else if (subscriptionId) onClose();
    } catch {
      onClose();
      client.peer.socket.destroy();
    } finally {
      client.off('event', onEvent);
      client.off('closed', onClose);
    }
  };
  client.on('event', onEvent);
  client.once('closed', onClose);
  try {
    const response = await client.request('subscribe', { session: input.session, ...(guided ? {} : { preferDelta: true }) });
    subscriptionId = response.subscriptionId;
    guard.snapshot = response.snapshot;
    if (guided && (!guard.wrap || guard.wrap.revision <= guard.snapshot.revision)) updateWrap(guard.snapshot);
    guard.close = close;
    return guard;
  } catch (error) {
    await close();
    throw error;
  }
}

// A retry of the same plan, including from another local adapter, cannot
// turn the same prompt into a second logical write.
function stepId(operationId, index) {
  const bytes = createHash('sha256').update(operationId.toLowerCase() + '/' + index).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x80;
  bytes[8] = (bytes[8] & 63) | 0x80;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

export async function assistedInput(client, params, { compact, signal } = {}) {
  const { replies, capture, observe, ...input } = params;
  const { session, generation, operationId, expectRevision, line } = input;
  const { access, brokerInstanceId } = client.hello;
  requireValue(!client.sshHost && client.hello.capabilities.includes('input.handoff'),
    'CAPABILITY_UNAVAILABLE', 'Use a local VTB broker with guarded handoff.');
  requireValue(access.permissions.includes('input'), 'FORBIDDEN', 'Assisted input requires write access.');
  requireValue(!access.requireConversation || input.conversationId, 'CONVERSATION_REQUIRED', 'Supply the conversation UUID for this grant.');
  requireValue(uuid.safeParse(session).success && uuid.safeParse(operationId).success &&
    Number.isSafeInteger(generation) && Number.isSafeInteger(expectRevision),
  'INVALID_INPUT', 'Supply the exact session UUID, operationId, generation and inspected expectRevision.');
  requireValue(typeof line === 'string' && line.trim() && !/[\x00-\x1f\x7f-\x9f]/u.test(line) &&
    input.keys === undefined && input.text === undefined && Boolean(capture) !== Boolean(replies) &&
    Object.keys(observe ?? {}).every(key => key === 'timeoutMs' || observe[key] === undefined),
  'INVALID_INPUT', 'Use one foreground line, one capture or replies option and only an optional observation timeout.');
  const timeoutMs = observe?.timeoutMs ?? 15000;
  requireValue(Number.isSafeInteger(timeoutMs) && timeoutMs >= 200 && timeoutMs <= 300000,
    'INVALID_WAIT', 'Use a timeout from 200 to 300000 ms.');

  const key = brokerInstanceId + '/' + session.toLowerCase();
  requireValue(!active.has(key), 'OPERATION_CONFLICT', 'An assisted input is in progress for this session.');
  active.add(key);
  let guard, result;
  try {
    guard = await watch(client, input, Boolean(replies));
    checkScreen(guard.snapshot, input, access.principalId);
    requireValue(!guard.stopped && !signal?.aborted, 'DISCONNECTED', 'Control changed or cancelled before submission.');
    const previous = await client.request('operation-status', { session, operationId, conversationId: input.conversationId });
    requireValue(previous.state === 'unknown' && previous.generation === null && previous.reason === null,
      'OPERATION_CONFLICT', 'Inspect the previous submission. Do not replay this operation.');
    if (capture) {
      const { captureCommand } = await import('./capture.js');
      result = await captureCommand(client, input, { capture, timeoutMs, signal,
        program: guard.snapshot.program, interrupted: () => guard.stopped });
    } else {
      result = await guidedInput(client, input, replies, { compact, signal, timeoutMs, guard });
    }
  } finally {
    await guard?.close();
    active.delete(key);
  }
  if (guard.stopped) {
    // A log reference is also a disclosure. Local evidence remains available
    // to the operator; a superseded writer receives only operation metadata.
    for (const key of ['stdout', 'stderr', 'truncated', 'logs', 'cleanupPending', 'snapshot', 'cursorLine']) delete result[key];
    if (capture) result.reason = guard.stopped;
    else result.stopped = guard.stopped;
  }
  return result;
}

async function guidedInput(client, input, replies, { compact, signal, timeoutMs, guard }) {
  const { session, operationId, conversationId } = input;
  const { guidedEnabled } = await import('./guided.js');
  const enabled = () => guidedEnabled(client.hello.brokerInstanceId, session);
  requireValue(await enabled(), 'GUIDED_DISABLED', 'Enable guided replies for this session in vtbtui Details.');
  const deadline = performance.now() + timeoutMs;
  let sent = 0, result;
  let next = input, previousLine = cursorLine(guard.snapshot);
  const finish = (stopped, receipt = result) => {
    const reply = compact ? compactResult('input', receipt) : receipt;
    return { ...reply, operationId, repliesSent: sent, ...(stopped && { stopped }) };
  };

  for (;;) {
    const remaining = Math.floor(deadline - performance.now());
    const interrupted = guard.stopped ?? (signal?.aborted ? 'cancelled' : undefined);
    if (interrupted && result) return finish(interrupted);
    if (remaining <= 150 && result) return finish('timeout');
    requireValue(remaining > 150 && !interrupted, 'DISCONNECTED', 'Cancelled before submission.');
    try {
      result = await client.request('input', { ...next, observe: { quietMs: 150, timeoutMs: remaining } }, remaining + 3000);
    } catch (error) {
      if (!result && !uncertain.has(error.code)) throw error;
      // The observation may fail even after a native write was accepted.
      // Query metadata only, and report the exact step if acceptance is unknown.
      let status;
      if (uncertain.has(error.code) && !client.peer.socket.destroyed && !client.timedOut && !signal?.aborted) {
        status = await client.request('operation-status', { session, operationId: next.operationId, conversationId }).catch(() => {});
      }
      const submitted = status?.state === 'submitted';
      const rejected = ['rejected', 'cancelled'].includes(status?.state);
      const pending = uncertain.has(error.code) && !submitted && !rejected;
      if (submitted && next !== input) sent++;
      const accepted = result?.submitted || submitted;
      return finish(error.code, {
        session, ...(accepted && { submitted: true }),
        state: pending ? 'unknown' : accepted ? 'submitted' : 'rejected',
        ...(pending && { pendingOperationId: next.operationId }),
      });
    }
    if (next !== input) sent++;
    const { snapshot } = result;
    if (guard.stopped || !holdsLease(snapshot, input, client.hello.access.principalId)) {
      const { snapshot: omitted, ...receipt } = result;
      return finish('handoff', receipt);
    }
    if (sent === replies.length) return finish();
    if (result.reason !== 'quiet') return finish(result.reason);
    const { prompt, answer } = replies[sent];
    const wrap = guard.wrap;
    const logicalPrompt = wrap?.revision === snapshot.revision ? cursorLine(snapshot, wrap.rows) : null;
    if (snapshot.status !== 'running' || snapshot.buffer !== 'normal' || logicalPrompt === null || sensitivePrompt.test(logicalPrompt) ||
        snapshot.revision <= result.beforeRevision || logicalPrompt !== prompt ||
        previousLine === prompt) return finish('unexpected-prompt');
    if (!await enabled()) return finish('disabled');
    previousLine = prompt;
    next = { ...input, operationId: stepId(operationId, sent), expectRevision: snapshot.revision, line: answer };
  }
}
