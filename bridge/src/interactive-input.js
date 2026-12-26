// Optional local adapter behavior. Every byte still goes through the normal
// input RPC, with an explicit lease, generation, operation and screen guard.
import { createHash } from 'node:crypto';
import { requireValue } from './errors.js';
import { uuid } from './protocol.js';
import { compactResult } from './compact.js';

const sensitivePrompt = /password|passphrase|\bpin\b|verification code|one.time code|密码|口令|验证码/iu;

function cursorLine(screen) {
  return screen.lines[screen.cursor.row]?.trimEnd() ?? '';
}

function checkScreen(screen, params, principalId) {
  requireValue(screen.status === 'running' && screen.buffer === 'normal',
    'SESSION_NOT_READY', 'Inspect the running shell before using an assisted input.');
  requireValue(!screen.private && !screen.control.private, 'PRIVATE_SESSION', 'Private sessions require manual interaction.');
  requireValue(screen.control.owner === 'agent' && screen.control.principalId === principalId &&
    screen.control.generation === params.generation, 'LEASE_REVOKED', 'The controller changed. Inspect the session.');
  requireValue(screen.revision === params.expectRevision, 'SCREEN_CHANGED', 'Inspect the new screen before sending input.');
  requireValue(!sensitivePrompt.test(cursorLine(screen)), 'PRIVATE_INPUT_REQUIRED', 'Leave private prompts to a human.');
}

// A subscribe read is deliberately passive. Unlike snapshot/wait it cannot
// acknowledge SCREEN_REQUIRED for a caller that has not inspected a handoff.
async function preview(client, session) {
  const { subscriptionId, snapshot } = await client.request('subscribe', { session });
  try {
    await client.request('unsubscribe', { subscriptionId });
  } catch (error) {
    client.peer.socket.destroy();
    throw error;
  }
  return snapshot;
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
  requireValue(!client.sshHost && client.hello.capabilities.includes('input.handoff'),
    'CAPABILITY_UNAVAILABLE', 'Use a local VTB broker with guarded handoff.');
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
  const screen = await preview(client, session);
  checkScreen(screen, input, client.hello.access.principalId);
  requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
  if (capture) {
    const { captureCommand } = await import('./capture.js');
    return captureCommand(client, input, { capture, timeoutMs, signal, program: screen.program });
  }

  const { guidedEnabled } = await import('./guided.js');
  const enabled = () => guidedEnabled(client.hello.brokerInstanceId, session);
  requireValue(await enabled(), 'GUIDED_DISABLED', 'Enable guided replies for this session in vtbtui Details.');
  const previous = await client.request('operation-status', { session, operationId, conversationId: input.conversationId });
  requireValue(previous.state === 'unknown', 'OPERATION_CONFLICT', 'Inspect the previous submission. Do not replay a prompt sequence.');
  const deadline = performance.now() + timeoutMs;
  let sent = 0, result;
  let next = input, previousLine = cursorLine(screen);
  const finish = stopped => {
    const reply = compact ? compactResult('input', result) : result;
    return { ...reply, operationId, repliesSent: sent, ...(stopped && { stopped }) };
  };

  for (;;) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 150 && result) return finish('timeout');
    requireValue(remaining > 150 && !signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
    result = await client.request('input', { ...next, observe: { quietMs: 150, timeoutMs: remaining } }, remaining + 3000);
    if (sent === replies.length) return finish();
    const { snapshot } = result;
    if (result.reason !== 'quiet') return finish(result.reason);
    const { prompt, answer } = replies[sent];
    if (snapshot.control.generation !== generation || snapshot.control.owner !== 'agent') return finish('handoff');
    if (snapshot.private || snapshot.buffer !== 'normal' || sensitivePrompt.test(cursorLine(snapshot)) ||
        snapshot.revision <= result.beforeRevision || cursorLine(snapshot) !== prompt ||
        previousLine === prompt) return finish('unexpected-prompt');
    if (!await enabled()) return finish('disabled');
    previousLine = prompt;
    next = { ...input, operationId: stepId(operationId, sent), expectRevision: snapshot.revision, line: answer };
    sent++;
  }
}
