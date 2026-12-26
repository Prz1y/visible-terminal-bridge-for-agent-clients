import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { BridgeError, requireValue } from './errors.js';
import { connectBridge, discoverBridge, resolveSession } from './ipc.js';
import { compactResult } from './compact.js';
import { createCrlfEncoder } from './crlf-export.js';
import { autoTakeover } from './viewer-input.js';

// CLI and stdio MCP each use one short-lived connection. A screen event is
// captured before issuing subscribe so even an immediate update is observable.
async function nextScreen(client, { session, since, preferDelta, generation, timeoutMs = 10000 }) {
  requireValue(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 300000,
    'INVALID_WAIT', 'Event timeout must be between 1 and 300000 ms.');
  let signal;
  const pending = new Promise(resolve => { signal = resolve; });
  const onEvent = event => {
    if (event.event === 'screen' && event.sessionId === session) signal(event);
  };
  const onClose = () => signal('closed');
  client.on('event', onEvent);
  client.once('closed', onClose);
  let timer;
  try {
    const { subscriptionId, snapshot } = await client.request('subscribe', { session, since, preferDelta });
    if (!snapshot.incremental || since !== snapshot.revision || snapshot.status !== 'running' ||
        (generation !== undefined && generation !== snapshot.control.generation)) {
      return { reason: 'current', snapshot };
    }
    timer = setTimeout(() => signal('timeout'), timeoutMs);
    const change = await pending;
    if (change === 'closed') throw new BridgeError('DISCONNECTED', 'Event connection closed. Read the latest screen.');
    if (change === 'timeout') return { reason: 'timeout', revision: snapshot.revision };
    requireValue(change.subscriptionId === subscriptionId, 'STATE_UNKNOWN', 'Unexpected subscription ID.');
    return { reason: 'event', event: change };
  } finally {
    clearTimeout(timer);
    client.off('event', onEvent);
    client.off('closed', onClose);
    // Closing this exclusively owned connection disposes its subscription.
  }
}

export function autoAttachEnv(value = process.env.VTB_AUTO_ATTACH) {
  const setting = value?.trim().toLowerCase();
  requireValue(setting === undefined || ['0', '1', 'false', 'true'].includes(setting),
    'INVALID_AUTO_ATTACH', 'Set VTB_AUTO_ATTACH to 1 or true to enable, 0 or false to disable.');
  return setting === '1' || setting === 'true';
}

export async function invoke(method, params, options = {}) {
  if (method === 'open' && !params.readOnly && !autoTakeover()) params = { ...params, autoTakeover: false };
  if (method === 'create' && params.attach && !params.attachOptions?.readOnly && !autoTakeover()) {
    params = { ...params, attachOptions: { ...params.attachOptions, autoTakeover: false } };
  }
  const result = await request(method, params, options);
  return options.compact ? compactResult(method, result) : result;
}

// Keep a single authenticated, instance-pinned connection while draining
// output to a local file. Never stitch a gap into a successful export.
export async function saveOutput(session, path, after = 0, follow = false, lineEndings) {
  requireValue(lineEndings === undefined || lineEndings === 'crlf',
    'INVALID_ARGUMENTS', 'Use --line-endings crlf or omit it for unchanged PTY output.');
  const encode = lineEndings === 'crlf' ? createCrlfEncoder() : undefined;
  const client = await connectBridge();
  let file, end;
  let writtenBytes = 0;
  const start = after;
  try {
    requireValue(client.hello.capabilities.includes('output'), 'CAPABILITY_UNAVAILABLE', 'Output capture is unavailable.');
    for (;;) {
      const page = await client.request('output', { session, after, limit: 262144 });
      if (page.gap || page.start !== after) {
        // Terminate the valid prefix without inspecting bytes beyond the gap.
        if (encode && file) {
          const tail = encode(Buffer.alloc(0), true);
          if (tail.length) await file.writeFile(tail);
        }
        throw new BridgeError('OUTPUT_GAP',
          'Output missing at byte ' + after + '. First available byte is ' + page.first + '.');
      }
      const data = Buffer.from(page.text);
      requireValue(page.session === session && page.next === after + data.length && page.next <= page.end &&
        (page.next === page.end || data.length > 0), 'STATE_UNKNOWN', 'Inconsistent output cursor.');
      file ??= await open(path, 'wx', 0o600);
      // Without --follow, stop at the first page's end even on a busy PTY.
      if (follow || end === undefined) end = page.end;
      const next = Math.min(page.next, end);
      const done = next === end && (!follow || page.status === 'exited' || page.status === 'lost');
      // Validate and clip in PTY bytes before converting the local copy.
      const chunk = data.subarray(0, next - after);
      const output = encode ? encode(chunk, done) : chunk;
      if (output.length) await file.writeFile(output);
      writtenBytes += output.length;
      after = next;
      if (done) {
        const receipt = { session, path, start, next, bytes: next - start, status: page.status, exit: page.exit };
        return encode ? { ...receipt, lineEndings, writtenBytes } : receipt;
      }
      if (after === end) await delay(50);
    }
  } finally {
    client.close();
    await file?.close();
  }
}

async function request(method, params, { role, autoStart = false, exact = false, timeoutMs, signal, compact }) {
  if (method === 'info') return discoverBridge(role);
  const client = await connectBridge({ role, autoStart });
  const cancel = () => client.close();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const rpc = method === 'events' ? 'subscribe' : method;
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
    const need = name => requireValue(client.hello.capabilities.includes(name),
      'CAPABILITY_UNAVAILABLE', 'The broker lacks ' + name + '. Use a matching build. Do not retry with weaker checks.');
    need(rpc);
    // Require deduplication before relying on a create operation ID.
    if (method === 'create' && params.operationId) need('create.once');
    if (method === 'create' && params.conversationId) need('create.conversationId');
    if (method === 'create' && (params.attach !== undefined || params.attachOptions !== undefined)) need('create.autoAttach');
    if (method === 'create' && params.holdOnExit !== undefined) need('create.holdOnExit');
    if (method === 'grant' && params.requireConversation) need('grant.requireConversation');
    if (method === 'close-view' && client.hello.access.role === 'agent') need('close-view.human');
    if (method === 'acquire' || method === 'input') need('input.handoff');
    if (method === 'acquire' && (params.includeSnapshot !== undefined || params.history !== undefined)) {
      need('acquire.includeSnapshot');
    }
    if (method === 'input' && params.observe?.settleQuietMs !== undefined) need('input.settleQuietMs');
    if (method === 'wait' && params.afterRevision !== undefined || params.observe?.text) need('wait.fresh');
    if (params.session && !exact && !(method === 'input' && (params.capture || params.replies)) &&
        !['forget', 'operation-status', 'logs'].includes(method)) {
      params = { ...params, session: await resolveSession(client, params.session) };
    }
    // Negotiate on the authenticated connection before submitting a write.
    if (compact && ((method === 'input' && params.observe && params.expectRevision !== undefined) ||
        (method === 'wait' && params.afterRevision !== undefined) ||
        (params.since !== undefined && !params.history))) {
      const info = await client.request('info');
      if (info.capabilities.observe.includes('delta')) params = { ...params, preferDelta: true };
    }
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
    if (method === 'events') return await nextScreen(client, params);
    if (method === 'input' && (params.capture || params.replies)) {
      const { assistedInput } = await import('./interactive-input.js');
      return await assistedInput(client, params, { compact, signal });
    }
    if ((method === 'list' || method === 'logs') && client.hello.capabilities.includes(method + '.details')) {
      params = { ...params, details: true };
    }
    return await client.request(method, params, timeoutMs);
  } finally {
    signal?.removeEventListener('abort', cancel);
    client.close();
  }
}
