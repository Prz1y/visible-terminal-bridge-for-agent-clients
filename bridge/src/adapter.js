import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { BridgeError, requireValue } from './errors.js';
import {
  bridgeInfo, checkPermissionProfile, connectBridge, discoverBridge, processGone, readRegistration, resolveSession,
} from './ipc.js';
import { compactResult, leanResult } from './compact.js';
import { createCrlfEncoder } from './crlf-export.js';
import { autoTakeover } from './viewer-input.js';

// Strictly read-only, side-effect-free methods safe to retry once on a fresh
// pooled connection if the reused IPC socket breaks mid-call. Mutating calls
// (create, input, close, acquire, renew, release, open, focus, close-view,
// forget, etc.) are NEVER retried automatically.
const RETRYABLE_READ_METHODS = new Set([
  'info', 'list', 'snapshot', 'output', 'wait', 'events',
  'operation-status', 'secret-status', 'logs',
]);

function formatResult(method, result, compact) {
  if (compact === 'lean') return leanResult(method, result);
  if (compact) return compactResult(method, result);
  return result;
}

function decorateInfo(client, rawInfo) {
  const info = { ...rawInfo, capabilities: { ...rawInfo.capabilities } };
  info.capabilities.features = client.hello.capabilities.filter(name => name.includes('.'));
  info.transport = client.sshHost ? 'ssh' : 'local';
  if (client.sshHost) info.sshHost = client.sshHost;
  return info;
}

async function offlineBridgeInfo() {
  const registration = await readRegistration();
  if (!registration) return bridgeInfo();
  return bridgeInfo(null, {
    status: 'unavailable', lastBrokerInstanceId: registration.brokerInstanceId,
    reason: processGone(registration.pid) ? 'OWNER_EXITED' : 'ENDPOINT_UNREACHABLE',
  });
}

function clientAlive(client) {
  return Boolean(client && !client.peer.closed && !client.peer.socket.destroyed && client.peer.socket.writable);
}

async function supportsDelta(client) {
  if (client._deltaSupported !== undefined) return client._deltaSupported;
  if (client._cachedInfo) {
    client._deltaSupported = client._cachedInfo.capabilities.observe.includes('delta');
    return client._deltaSupported;
  }
  if (!client._infoPromise) {
    client._infoPromise = client.request('info').then(info => {
      client._cachedInfo = info;
      client._deltaSupported = info.capabilities.observe.includes('delta');
      return info;
    }).finally(() => {
      client._infoPromise = null;
    });
  }
  const info = await client._infoPromise;
  return info.capabilities.observe.includes('delta');
}

// A screen event listener is bound before issuing subscribe so even an
// immediate update is observable. Pooled connections unsubscribe on return;
// ephemeral connections dispose their subscription on close.
async function nextScreen(client, { session, since, preferDelta, generation, timeoutMs = 10000 }, { pooled = false, signal } = {}) {
  requireValue(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 300000,
    'INVALID_WAIT', 'Event timeout must be between 1 and 300000 ms.');
  let notify;
  const pending = new Promise(resolve => { notify = resolve; });
  let subscriptionId;
  const onEvent = event => {
    if (event.event === 'screen' && event.sessionId === session &&
        (!subscriptionId || event.subscriptionId === subscriptionId)) {
      notify(event);
    }
  };
  const onClose = () => notify('closed');
  const onAbort = () => notify('aborted');
  client.on('event', onEvent);
  client.once('closed', onClose);
  signal?.addEventListener('abort', onAbort, { once: true });
  let timer;
  try {
    const sub = await client.request('subscribe', { session, since, preferDelta });
    subscriptionId = sub.subscriptionId;
    const { snapshot } = sub;
    if (!snapshot.incremental || since !== snapshot.revision || snapshot.status !== 'running' ||
        (generation !== undefined && generation !== snapshot.control.generation)) {
      return { reason: 'current', snapshot };
    }
    if (signal?.aborted) throw new BridgeError('DISCONNECTED', 'Cancelled.');
    timer = setTimeout(() => notify('timeout'), timeoutMs);
    const change = await pending;
    if (change === 'aborted') throw new BridgeError('DISCONNECTED', 'Cancelled.');
    if (change === 'closed') throw new BridgeError('DISCONNECTED', 'Event connection closed. Read the latest screen.');
    if (change === 'timeout') return { reason: 'timeout', revision: snapshot.revision };
    requireValue(change.subscriptionId === subscriptionId, 'STATE_UNKNOWN', 'Unexpected subscription ID.');
    return { reason: 'event', event: change };
  } finally {
    clearTimeout(timer);
    client.off('event', onEvent);
    client.off('closed', onClose);
    signal?.removeEventListener('abort', onAbort);
    if (pooled && subscriptionId && clientAlive(client)) {
      await client.request('unsubscribe', { subscriptionId }).catch(() => {});
    }
  }
}

async function prepareParams(client, method, params, { exact = false, compact = false, useCachedInfo = false }) {
  const rpc = method === 'events' ? 'subscribe' : method;
  const need = name => requireValue(client.hello.capabilities.includes(name),
    'CAPABILITY_UNAVAILABLE', 'The broker lacks ' + name + '. Use a matching build. Do not retry with weaker checks.');
  need(rpc);
  // Require deduplication before relying on a create operation ID.
  if (method === 'create' && params.operationId) need('create.once');
  if (method === 'create' && params.conversationId) need('create.conversationId');
  if (method === 'grant' && params.requireConversation) need('grant.requireConversation');
  if (method === 'close-view' && client.hello.access.role === 'agent') need('close-view.human');
  if (method === 'acquire' || method === 'input') need('input.handoff');
  if (method === 'wait' && params.afterRevision !== undefined || params.observe?.text) need('wait.fresh');
  if (params.session && !exact && !['forget', 'operation-status', 'logs'].includes(method)) {
    params = { ...params, session: await resolveSession(client, params.session) };
  }
  // Negotiate on the authenticated connection before submitting a write.
  if (compact && ((method === 'input' && params.observe && params.expectRevision !== undefined) ||
      (method === 'wait' && params.afterRevision !== undefined) ||
      (params.since !== undefined && !params.history))) {
    const delta = useCachedInfo
      ? await supportsDelta(client)
      : (await client.request('info')).capabilities.observe.includes('delta');
    if (delta) params = { ...params, preferDelta: true };
  }
  if ((method === 'list' || method === 'logs') && client.hello.capabilities.includes(method + '.details')) {
    params = { ...params, details: true };
  }
  return params;
}

export async function invoke(method, params, options = {}) {
  if (method === 'open' && !params.readOnly && !autoTakeover()) params = { ...params, autoTakeover: false };
  const result = await request(method, params, options);
  return formatResult(method, result, options.compact);
}

// Persistent connection pool for long-lived adapters such as stdio MCP.
// Reuses one authenticated BridgeClient (avoiding per-call Windows PowerShell
// ACL checks and pipe handshakes) and caches broker capabilities on that
// connection. Never retries mutating calls if the connection breaks.
export function createBridgePool({ role } = {}) {
  let active = null;
  let connecting = null;
  let connectingAutoStart = false;
  let closed = false;
  const activeEvents = new Set();

  function detach(client) {
    if (active === client) active = null;
  }

  async function ensureClient(autoStart = false) {
    requireValue(!closed, 'DISCONNECTED', 'Bridge adapter is shutting down.');
    checkPermissionProfile();
    if (clientAlive(active)) return active;
    if (active) detach(active);

    if (connecting) {
      try {
        const client = await connecting;
        if (closed) {
          client.close();
          throw new BridgeError('DISCONNECTED', 'Bridge adapter is shutting down.');
        }
        if (clientAlive(client)) return client;
      } catch (error) {
        // If an in-flight connect without autoStart failed with BROKER_UNAVAILABLE
        // and this caller requested autoStart, fall through and start the broker.
        if (!(autoStart && !connectingAutoStart && error?.code === 'BROKER_UNAVAILABLE')) throw error;
      }
    }

    connectingAutoStart = Boolean(autoStart);
    const pending = connectBridge({ role, autoStart });
    connecting = pending;
    try {
      const client = await pending;
      if (closed) {
        client.close();
        throw new BridgeError('DISCONNECTED', 'Bridge adapter is shutting down.');
      }
      client.once('closed', () => detach(client));
      active = client;
      return client;
    } finally {
      if (connecting === pending) {
        connecting = null;
        connectingAutoStart = false;
      }
    }
  }

  async function executeOn(client, method, params, options) {
    const { exact = false, timeoutMs, signal, compact } = options;
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');

    if (method === 'info') {
      const rawInfo = await client.request('info', {}, timeoutMs);
      client._cachedInfo = rawInfo;
      client._deltaSupported = rawInfo.capabilities.observe.includes('delta');
      return decorateInfo(client, rawInfo);
    }

    const prepared = await prepareParams(client, method, params, { exact, compact, useCachedInfo: true });
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');

    if (method === 'events') {
      // One broker connection allows at most 1 subscription per session and 8 total.
      // Fall back to a dedicated ephemeral connection only for overlapping watches.
      if (activeEvents.has(prepared.session) || activeEvents.size >= 8) {
        return request('events', prepared, { ...options, role, exact: true });
      }
      activeEvents.add(prepared.session);
      try {
        return await nextScreen(client, prepared, { pooled: true, signal });
      } finally {
        activeEvents.delete(prepared.session);
      }
    }

    if (!signal) return await client.request(method, prepared, timeoutMs);

    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        // Only tear down the shared socket if no other RPC shares it; otherwise
        // fail just this cancelled caller without disturbing peer requests.
        if (client.requests.size <= 1) {
          detach(client);
          client.close();
        }
        reject(new BridgeError('DISCONNECTED', 'Cancelled.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      client.request(method, prepared, timeoutMs).then(
        value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        error => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  async function poolInvoke(method, params = {}, options = {}) {
    if (method === 'open' && !params.readOnly && !autoTakeover()) params = { ...params, autoTakeover: false };
    const { autoStart = false, signal, compact } = options;
    const retryable = RETRYABLE_READ_METHODS.has(method);

    for (let attempt = 0; ; attempt++) {
      let client;
      try {
        client = await ensureClient(autoStart);
      } catch (error) {
        if (method === 'info' && error?.code === 'BROKER_UNAVAILABLE' && process.env.VTB_SSH_HOST === undefined) {
          return formatResult(method, await offlineBridgeInfo(), compact);
        }
        throw error;
      }

      try {
        const result = await executeOn(client, method, params, options);
        return formatResult(method, result, compact);
      } catch (error) {
        const broken = !clientAlive(client) && (error?.code === 'DISCONNECTED' || error?.code === 'STATE_UNKNOWN');
        if (broken) detach(client);
        if (attempt === 0 && retryable && broken && !closed && !signal?.aborted) {
          continue;
        }
        if (method === 'info' && error?.code === 'BROKER_UNAVAILABLE' && process.env.VTB_SSH_HOST === undefined) {
          return formatResult(method, await offlineBridgeInfo(), compact);
        }
        throw error;
      }
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    const current = active;
    active = null;
    if (current) {
      current.close();
      current.peer.socket.unref();
    }
    if (connecting) {
      connecting.then(client => {
        client.close();
        client.peer.socket.unref();
      }, () => {});
    }
  }

  return {
    invoke: poolInvoke,
    close,
    get client() { return active; },
  };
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
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
    params = await prepareParams(client, method, params, { exact, compact, useCachedInfo: false });
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
    if (method === 'events') return await nextScreen(client, params);
    return await client.request(method, params, timeoutMs);
  } finally {
    signal?.removeEventListener('abort', cancel);
    client.close();
  }
}
