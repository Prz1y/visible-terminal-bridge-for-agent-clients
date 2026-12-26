import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { BridgeError, requireValue } from './errors.js';
import { checkPermissionProfile, connectBridge, readBridgeInfo, resolveSession,
  unavailableBridgeInfo } from './ipc.js';
import { compactResult } from './compact.js';
import { createCrlfEncoder } from './crlf-export.js';
import { autoTakeover } from './viewer-input.js';

function clientAlive(client) {
  const socket = client?.peer.socket;
  return Boolean(socket && !client.timedOut && !client.peer.closed && !socket.destroyed && socket.writable &&
    !socket.writableEnded && !socket.readableEnded);
}

function checkInstance(client) {
  const pin = process.env.VTB_BROKER_INSTANCE_ID;
  const runtime = client.sshHost ? process.env.VTB_SSH_RUNTIME_ID : undefined;
  requireValue((pin === undefined || pin === client.hello.brokerInstanceId) &&
    (runtime === undefined || runtime === client.hello.runtimeId),
  'STALE_INSTANCE', 'The selected broker instance is unavailable. Inspect the runtime before reconnecting.');
}

function checkCancellation(signal) {
  requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled. Read the session before retrying input.');
}

function disconnectOnUncertainty(client, error) {
  // A timed-out request may still be running on the broker, even if the
  // local request map is empty. Never lend out that connection again.
  if (['REQUEST_TIMEOUT', 'STATE_UNKNOWN', 'DISCONNECTED', 'STALE_INSTANCE', 'AUTHENTICATION_FAILED',
    'ALREADY_SUBSCRIBED'].includes(error?.code)) client.peer.socket.destroy();
}

// A screen event is captured before issuing subscribe so even an immediate
// update is observable. One exclusively borrowed connection owns the feed.
async function nextScreen(client, { session, since, preferDelta, generation, timeoutMs = 10000 }, signal) {
  requireValue(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 300000,
    'INVALID_WAIT', 'Event timeout must be between 1 and 300000 ms.');
  let notify, subscriptionId;
  const pending = new Promise(resolve => { notify = resolve; });
  const onEvent = event => {
    if (event.event === 'screen' && event.sessionId === session) notify(event);
  };
  const onClose = () => notify('closed');
  client.on('event', onEvent);
  client.once('closed', onClose);
  let timer;
  try {
    checkCancellation(signal);
    const response = await client.request('subscribe', { session, since, preferDelta });
    subscriptionId = response.subscriptionId;
    const { snapshot } = response;
    checkCancellation(signal);
    if (!snapshot.incremental || since !== snapshot.revision || snapshot.status !== 'running' ||
        (generation !== undefined && generation !== snapshot.control.generation)) {
      return { reason: 'current', snapshot };
    }
    timer = setTimeout(() => notify('timeout'), timeoutMs);
    const change = await pending;
    checkCancellation(signal);
    if (change === 'closed') throw new BridgeError('DISCONNECTED', 'Event connection closed. Read the latest screen.');
    if (change === 'timeout') return { reason: 'timeout', revision: snapshot.revision };
    requireValue(change.subscriptionId === subscriptionId, 'STATE_UNKNOWN', 'Unexpected subscription ID.');
    return { reason: 'event', event: change };
  } finally {
    clearTimeout(timer);
    client.off('event', onEvent);
    client.off('closed', onClose);
    if (subscriptionId && clientAlive(client)) {
      try {
        await client.request('unsubscribe', { subscriptionId });
      } catch {
        // The receipt above remains valid, but any ambiguous subscription
        // cleanup makes this connection unsafe to reuse.
        client.peer.socket.destroy();
      }
    }
  }
}

export function autoAttachEnv(value = process.env.VTB_AUTO_ATTACH) {
  const setting = value?.trim().toLowerCase();
  requireValue(setting === undefined || ['0', '1', 'false', 'true'].includes(setting),
    'INVALID_AUTO_ATTACH', 'Set VTB_AUTO_ATTACH to 1 or true to enable, 0 or false to disable.');
  return setting === '1' || setting === 'true';
}

// Execute on an exclusively owned authenticated connection. The caller
// (single-use CLI or pool.withClient) handles cancellation and lifetime.
export async function invokeOnClient(client, method, params = {}, { exact = false, timeoutMs, signal, compact } = {}) {
  try {
    checkCancellation(signal);
    if (method === 'info') {
      const info = await readBridgeInfo(client, timeoutMs);
      return compact ? compactResult(method, info) : info;
    }
    if (method === 'open' && !params.readOnly && !autoTakeover()) params = { ...params, autoTakeover: false };
    if (method === 'create' && params.attach && !params.attachOptions?.readOnly && !autoTakeover()) {
      params = { ...params, attachOptions: { ...params.attachOptions, autoTakeover: false } };
    }
    const rpc = method === 'events' ? 'subscribe' : method;
    const need = name => requireValue(client.hello.capabilities.includes(name),
      'CAPABILITY_UNAVAILABLE', 'The broker lacks ' + name + '. Use a matching build. Do not retry with weaker checks.');
    need(rpc);
    // Require deduplication before relying on a create operation ID.
    if (method === 'create' && params.operationId) need('create.once');
    if (method === 'create' && params.conversationId) need('create.conversationId');
    if (method === 'create' && (params.attach !== undefined || params.attachOptions !== undefined)) need('create.autoAttach');
    if (method === 'create' && params.creationContext !== undefined) need('create.creationContext');
    if (method === 'list' && params.creationContext) need('list.creationContext');
    if (method === 'create' && params.holdOnExit !== undefined) need('create.holdOnExit');
    if (method === 'grant' && params.requireConversation) need('grant.requireConversation');
    if (method === 'close-view' && client.hello.access.role === 'agent') need('close-view.human');
    if (method === 'acquire' || method === 'input') need('input.handoff');
    if (method === 'acquire' && (params.includeSnapshot !== undefined || params.history !== undefined)) {
      need('acquire.includeSnapshot');
    }
    if (method === 'input' && params.observe?.settleQuietMs !== undefined) need('input.settleQuietMs');
    if (method === 'wait' && params.afterRevision !== undefined || params.observe?.text) need('wait.fresh');
    if (method === 'input' && (params.capture || params.replies)) {
      const { assistedInput } = await import('./interactive-input.js');
      return await assistedInput(client, params, { compact, signal });
    }
    if (params.session && !exact && !['forget', 'operation-status', 'logs'].includes(method)) {
      params = { ...params, session: await resolveSession(client, params.session) };
    }
    // Negotiate on the authenticated connection before submitting a write.
    if (compact && ((method === 'input' && params.observe && params.expectRevision !== undefined) ||
        (method === 'wait' && params.afterRevision !== undefined) ||
        (params.since !== undefined && !params.history))) {
      const info = await client.request('info');
      if (info.capabilities.observe.includes('delta')) params = { ...params, preferDelta: true };
    }
    checkCancellation(signal);
    if ((method === 'list' || method === 'logs') && client.hello.capabilities.includes(method + '.details')) {
      params = { ...params, details: true };
    }
    const result = method === 'events' ? await nextScreen(client, params, signal) :
      await client.request(method, params, timeoutMs);
    // A close receipt records this client's intent. The PTY's exit status
    // cannot establish which process ended it or the fate of a remote job.
    if (method === 'close') result.closeRequested = true;
    if (method === 'output' || (method === 'input' && result.snapshot)) result.capture = 'merged';
    return compact ? compactResult(method, result) : result;
  } catch (error) {
    disconnectOnUncertainty(client, error);
    throw error;
  }
}

export async function invoke(method, params = {}, options = {}) {
  const { role, autoStart = false, signal } = options;
  let client;
  const cancel = () => client?.peer.socket.destroy();
  try {
    checkCancellation(signal);
    client = await connectBridge({ role, autoStart: method !== 'info' && autoStart, signal });
    signal?.addEventListener('abort', cancel, { once: true });
    return await invokeOnClient(client, method, params, options);
  } catch (error) {
    if (method === 'info') {
      const info = await unavailableBridgeInfo(error);
      return options.compact ? compactResult(method, info) : info;
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    client?.close();
  }
}

// Each slot is reserved for one invocation, including name lookup,
// capability checks, observations and subscription cleanup. Connection-level
// cancellation then remains equivalent to the single-use CLI, even with
// other long-running calls. No submitted request is automatically replayed.
const poolSize = 8;

export function createBridgePool({ role } = {}) {
  const slots = Array.from({ length: poolSize }, () => ({ busy: false, client: null, cancel: null }));
  const waiters = [];
  let closed = false;
  let connecting;

  function checkAvailable(signal) {
    requireValue(!closed, 'DISCONNECTED', 'Bridge adapter is shutting down.');
    checkCancellation(signal);
    checkPermissionProfile();
  }

  function discard(slot) {
    const client = slot.client;
    slot.client = null;
    // Works for both local Socket and SSH Duplex. Destroy cancels pending
    // broker work; merely failing a local promise would leave it running.
    client?.peer.socket.destroy();
  }

  async function checkout(signal) {
    checkAvailable(signal);
    const free = slots.find(slot => !slot.busy && clientAlive(slot.client)) ?? slots.find(slot => !slot.busy);
    if (free) {
      free.busy = true;
      return free;
    }
    return new Promise((resolve, reject) => {
      const waiter = { signal, resolve, reject, cancel: () => {
        waiters.splice(waiters.indexOf(waiter), 1);
        reject(new BridgeError('DISCONNECTED', 'Cancelled before submission.'));
      } };
      waiters.push(waiter);
      signal?.addEventListener('abort', waiter.cancel, { once: true });
    });
  }

  function release(slot) {
    const waiter = waiters.shift();
    if (waiter) {
      waiter.signal?.removeEventListener('abort', waiter.cancel);
      waiter.resolve(slot);
    } else slot.busy = false;
  }

  async function open(slot, autoStart, signal) {
    checkAvailable(signal);
    const client = await connectBridge({ role, autoStart, signal });
    try {
      checkAvailable(signal);
      requireValue(clientAlive(client), 'DISCONNECTED', 'Bridge connection closed before submission.');
      const { brokerInstanceId, runtimeId, access } = client.hello;
      requireValue(slots.every(item => !clientAlive(item.client) ||
        item.client.hello.brokerInstanceId === brokerInstanceId && item.client.hello.runtimeId === runtimeId &&
        item.client.hello.access.principalId === access.principalId), 'STALE_INSTANCE',
      'A different broker or principal was selected while older connections are live.');
      slot.client = client;
      client.once('closed', () => { if (slot.client === client) slot.client = null; });
    } catch (error) {
      client.peer.socket.destroy();
      throw error;
    }
  }

  async function connect(slot, autoStart, signal) {
    // When the runtime is cold, permit only one handshake / autoStart attempt
    // at a time. Once authenticated, reads can open other slots in parallel.
    // Each caller has its own result and may authorize startup independently.
    for (;;) {
      if (!autoStart && slots.some(item => clientAlive(item.client))) return open(slot, autoStart, signal);
      if (!connecting) {
        const pending = open(slot, autoStart, signal);
        connecting = pending.catch(() => {});
        try { return await pending; }
        finally { connecting = undefined; }
      }
      await connecting;
      checkAvailable(signal);
    }
  }

  // Calls which need several existing primitives may use this entry point.
  // Await all operations and clean up subscriptions before returning. Use
  // invokeOnClient for normal RPCs and never retain the borrowed client.
  async function withClient({ autoStart = false, signal } = {}, action) {
    const slot = await checkout(signal);
    let connection, rejectCancelled;
    const interruption = new Promise((_, reject) => { rejectCancelled = reject; });
    const cancel = () => {
      connection?.abort();
      discard(slot);
      rejectCancelled(new BridgeError('DISCONNECTED', 'Cancelled. Read the session before retrying input.'));
    };
    slot.cancel = cancel;
    signal?.addEventListener('abort', cancel, { once: true });
    const execution = (async () => {
      try {
        checkAvailable(signal);
        if (!clientAlive(slot.client)) {
          discard(slot);
          connection = new AbortController();
          await connect(slot, autoStart, connection.signal);
        }
        checkAvailable(signal);
        const client = slot.client;
        requireValue(clientAlive(client), 'DISCONNECTED', 'Bridge connection closed before submission.');
        checkInstance(client);
        return await action(client);
      } catch (error) {
        if (slot.client) disconnectOnUncertainty(slot.client, error);
        throw error;
      } finally {
        signal?.removeEventListener('abort', cancel);
        slot.cancel = null;
        if (closed || signal?.aborted || !clientAlive(slot.client) || slot.client.requests.size) discard(slot);
        release(slot);
      }
    })();
    // Cancellation returns promptly, but the reserved slot is only released
    // once its pending connection or operation has actually settled.
    return Promise.race([execution, interruption]);
  }

  async function poolInvoke(method, params = {}, options = {}) {
    try {
      return await withClient({ ...options, autoStart: method !== 'info' && options.autoStart },
        client => invokeOnClient(client, method, params, options));
    } catch (error) {
      if (method === 'info') {
        const info = await unavailableBridgeInfo(error);
        return options.compact ? compactResult(method, info) : info;
      }
      throw error;
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const waiter of waiters.splice(0)) {
      waiter.signal?.removeEventListener('abort', waiter.cancel);
      waiter.reject(new BridgeError('DISCONNECTED', 'Bridge adapter is shutting down.'));
    }
    for (const slot of slots) {
      if (slot.cancel) slot.cancel();
      else discard(slot);
    }
  }

  return { invoke: poolInvoke, withClient, close };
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
        const receipt = { session, path, start, next, bytes: next - start, status: page.status, exit: page.exit, capture: 'merged' };
        return encode ? { ...receipt, lineEndings, writtenBytes } : receipt;
      }
      if (after === end) await delay(50);
    }
  } finally {
    client.close();
    await file?.close();
  }
}
