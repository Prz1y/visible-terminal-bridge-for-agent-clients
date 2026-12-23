import { randomUUID } from 'node:crypto';
import { requireValue } from './errors.js';

// All observers of a session share the parser's coalesced render tick. No
// subscription participates in viewer registration, resizing or arbitration.
const feeds = new WeakMap();

function publish(subscription, kind) {
  const { context, session, subscriptionId } = subscription;
  if (context.abort.signal.aborted) return;
  const socket = context.peer.socket;
  const update = { kind, subscriptionId, info: session.info() };
  if (kind === 'privacy') subscription.since = undefined;
  if (kind === 'change') {
    if (!session.canDisclose(context) || session.revision === subscription.since) return;
    if (socket.writableNeedDrain) {
      // Hold only a resync bit. Control and lifecycle events still go through
      // the normal bounded peer queue (overflow disconnects this reader).
      subscription.since = undefined;
      if (!subscription.drain) {
        subscription.drain = () => {
          subscription.drain = null;
          publish(subscription, 'change');
        };
        socket.once('drain', subscription.drain);
      }
      return;
    }
  }
  if (['change', 'privacy', 'exited', 'lost'].includes(kind) && session.canDisclose(context)) {
    update.snapshot = session.readSnapshot({ structured: true, since: subscription.since, preferDelta: subscription.preferDelta });
    subscription.since = update.snapshot.revision;
  }
  context.notify({ session, viewId: null }, 'screen', update);
}

function feedFor(session) {
  let feed = feeds.get(session);
  if (feed) return feed;
  feed = new Set();
  feeds.set(session, feed);
  const broadcast = kind => {
    for (const subscription of feed) publish(subscription, kind);
  };
  const listeners = {
    paint: () => broadcast('change'),
    control: () => broadcast('control'),
    privacy: () => broadcast('privacy'),
    state: transition => {
      if (transition === 'closing' || transition === 'close-failed') broadcast(transition);
    },
    end: () => broadcast(session.status),
    dispose() {
      broadcast('forgotten');
      for (const { context, subscriptionId } of feed) unsubscribe(context, subscriptionId);
    },
  };
  for (const [name, fn] of Object.entries(listeners)) session.on(name, fn);
  feed.close = () => {
    for (const [name, fn] of Object.entries(listeners)) session.off(name, fn);
    feeds.delete(session);
  };
  return feed;
}

export async function subscribe(context, session, since, preferDelta) {
  await session.disclose(context, () => session.pending);
  requireValue(!session.disposed && !context.abort.signal.aborted, 'DISCONNECTED', 'Subscription target disconnected.');
  session.requireDisclosure(context);
  if (!context.subscriptions) {
    context.subscriptions = new Map();
    context.abort.signal.addEventListener('abort', () => {
      for (const id of context.subscriptions.keys()) unsubscribe(context, id);
    }, { once: true });
  }
  requireValue(context.subscriptions.size < 8, 'SUBSCRIPTION_LIMIT', 'At most eight subscriptions per connection.');
  requireValue(![...context.subscriptions.values()].some(item => item.session === session),
    'ALREADY_SUBSCRIBED', 'This connection already observes that session.');
  const snapshot = session.readSnapshot({ structured: true, since, preferDelta });
  const subscriptionId = randomUUID();
  const subscription = { context, session, subscriptionId, since: snapshot.revision, preferDelta };
  context.subscriptions.set(subscriptionId, subscription);
  feedFor(session).add(subscription);
  return { subscriptionId, snapshot };
}

export function unsubscribe(context, id) {
  const subscription = context.subscriptions?.get(id);
  requireValue(subscription, 'SUBSCRIPTION_NOT_FOUND', 'No such subscription on this connection.');
  if (subscription.drain) context.peer.socket.off('drain', subscription.drain);
  const feed = feeds.get(subscription.session);
  feed.delete(subscription);
  if (!feed.size) feed.close();
  context.subscriptions.delete(id);
  return { unsubscribed: true };
}
