import { BridgeError, requireValue } from './errors.js';
import { connectBridge, discoverBridge, resolveSession } from './ipc.js';

// CLI and stdio MCP each use one short-lived connection. A screen event is
// captured before issuing subscribe so even an immediate update is observable.
async function nextScreen(client, { session, since, generation, timeoutMs = 10000 }) {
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
    const { subscriptionId, snapshot } = await client.request('subscribe', { session, since });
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

export async function invoke(method, params, { role, autoStart = false, exact = false, timeoutMs, signal } = {}) {
  if (method === 'info') return discoverBridge(role);
  const client = await connectBridge({ role, autoStart });
  const cancel = () => client.close();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const rpc = method === 'events' ? 'subscribe' : method;
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
    requireValue(client.hello.capabilities.includes(rpc),
      'CAPABILITY_UNAVAILABLE', 'The selected broker does not support this method.');
    if (params.session && !exact && !['forget', 'operation-status', 'logs'].includes(method)) {
      params = { ...params, session: await resolveSession(client, params.session) };
    }
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
    if (method === 'events') return await nextScreen(client, params);
    return await client.request(method, params, timeoutMs);
  } finally {
    signal?.removeEventListener('abort', cancel);
    client.close();
  }
}
