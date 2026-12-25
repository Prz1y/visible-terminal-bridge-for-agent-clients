import { createHash, randomUUID } from 'node:crypto';
import { BridgeError, requireValue } from './errors.js';

const retentionMs = 5 * 60 * 1000;
const capacity = 4096;

// The session owns the map. UUID components cannot contain a slash.
function operationKey(principalId, operationId, conversationId) {
  // UUID text is case-insensitive. A client reformatting the same ID must
  // never cause another native write. Lease tokens remain exact.
  return (conversationId ? principalId + '/' + conversationId : principalId) + '/' + operationId.toLowerCase();
}

// Store a digest of the fixed field order, never the request, input, lease or screen.
function fingerprint({ lease, generation, line, text, keys, expectRevision, observe }) {
  return createHash('sha256').update(JSON.stringify([
    lease, generation, line, text, keys, expectRevision,
    observe && [observe.text, observe.timeoutMs, observe.quietMs, observe.exit,
      observe.afterEcho, observe.settleQuietMs],
  ])).digest('hex');
}

function disposeRecord(record) {
  if (!record) return;
  record.disposed = true;
  if (record.anchor?.marker) {
    record.anchor.marker.dispose();
    record.anchor.marker = null;
  }
}

export function unknownOperation(session, operationId) {
  return { session, operationId, state: 'unknown', reason: null, revision: null, generation: null };
}

export class SessionInput {
  constructor(session) {
    this.session = session;
    this.tail = Promise.resolve();
    this.records = new Map();
    this.sweepTimer = null;
  }

  sweep(now = performance.now()) {
    let next = Infinity;
    for (const [id, record] of this.records) {
      if (record.expires <= now) {
        disposeRecord(record);
        this.records.delete(id);
      } else if (record.anchor?.marker && record.expires < next) {
        next = record.expires;
      }
    }
    clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    if (next < Infinity) {
      this.sweepTimer = setTimeout(() => this.sweep(), Math.max(1, Math.ceil(next - now))).unref();
    }
  }

  dispose() {
    clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    for (const record of this.records.values()) disposeRecord(record);
  }

  // The backend call transfers ownership of the bytes. On Windows the
  // helper acknowledges later. Neither cancellation nor takeover after
  // this boundary can recall the write. Observation never occupies the tail.
  serialize(task) {
    const result = this.tail.then(task);
    this.tail = result.catch(() => {});
    return result;
  }

  status(principalId, operationId, conversationId) {
    const key = operationKey(principalId, operationId, conversationId);
    const record = this.records.get(key);
    if (record?.expires <= performance.now()) {
      disposeRecord(record);
      this.records.delete(key);
    }
    return { ...(this.records.get(key)?.status ?? unknownOperation(this.session.id, operationId)) };
  }

  submit(params, principalId, viewId, check, encode, signal, echoHits = 0) {
    const session = this.session;
    const operationId = params.operationId ?? randomUUID();
    const action = viewId ? 'human-input' : 'input';
    const key = operationKey(principalId, operationId, params.conversationId);
    const digest = params.operationId && fingerprint(params);
    const generation = session.control.generation;
    const decision = (outcome, reason = null) =>
      session.decision(action, principalId, outcome, { reason, viewId, operationId, generation, conversationId: params.conversationId });
    const now = performance.now();
    this.sweep(now);
    if (params.operationId) {
      const old = this.records.get(key);
      if (old && !(old.expires <= now)) {
        if (old.digest !== digest) {
          decision('rejected', 'OPERATION_CONFLICT');
          throw new BridgeError('OPERATION_CONFLICT', 'This operation ID was already used with different input.');
        }
        decision('duplicate');
        if (old.pending) return old.pending;
        if (old.status.state === 'submitted') return this.receipt(old, operationId);
        throw new BridgeError(old.status.reason, 'The previous input was not confirmed. Check operation status.');
      }
      if (old) disposeRecord(old);
      if (this.records.size >= capacity) {
        decision('rejected', 'OPERATION_LIMIT');
        throw new BridgeError('OPERATION_LIMIT', 'Input receipt capacity reached. Wait for older records to expire.');
      }
    }
    const status = { ...unknownOperation(session.id, operationId), generation };
    const record = { status, digest };
    if (params.operationId) this.records.set(key, record);
    const mark = (state, reason = null) => {
      Object.assign(status, { state, reason });
      decision(state, reason);
    };
    const validate = () => {
      requireValue(!signal?.aborted, 'DISCONNECTED', 'The client disconnected before submission.');
      check(generation);
    };
    const run = async () => {
      try {
        validate();
        mark('queued');
        await this.serialize(async () => {
          validate();
          const screen = session.pending;
          if (!viewId) {
            // Wake a waiting agent on revocation, even if output is stalled.
            let wake;
            const revoked = new Promise(resolve => { wake = resolve; });
            const changed = control => { if (control.generation !== generation) wake(); };
            session.on('control', changed);
            signal?.addEventListener('abort', wake, { once: true });
            try {
              await Promise.race([screen, revoked]);
            } finally {
              session.off('control', changed);
              signal?.removeEventListener('abort', wake);
            }
          }
          const data = encode();
          validate();
          // Another output chunk or resize may have queued while the first
          // one drained, before the parser has advanced the visible revision.
          requireValue(params.expectRevision === undefined || screen === session.pending,
            'SCREEN_CHANGED', 'The screen changed. Read it again before sending input.');
          if (viewId) status.revision = session.revision;
          else {
            // Read behind all bytes received before submission, ahead of any
            // reply. Both inline observation and a later wait use this base.
            const marker = params.observe?.text;
            const epoch = session.privacyEpoch;
            const capture = () => {
              status.revision = session.revision;
              if (session.disposed || record.disposed || session.privacyEpoch !== epoch) return;
              if (marker) {
                record.beforeMatches = session.display.matchCount(status.revision, marker);
                if (echoHits > 0) record.anchor = session.display.createAnchor(marker);
              } else if (!params.observe) session.display.read(status.revision, false);
            };
            if (screen === session.pending) capture();
            else record.baseline = session.pending.then(capture).catch(() => { status.revision = null; });
          }
          // A new holder cannot acknowledge a handoff while the preceding
          // writer's bytes are still in transit to the backend.
          this.writing = true;
          try {
            const ack = session.pty.write(data);
            mark('sent');
            await ack;
          } finally {
            this.writing = false;
          }
          mark('submitted');
        });
        // A pending parser checkpoint must not hold the native write queue.
        return this.receipt(record, params.operationId);
      } catch (error) {
        disposeRecord(record);
        if (status.state === 'sent') {
          mark('unknown', 'STATE_UNKNOWN');
          throw new BridgeError('STATE_UNKNOWN', 'Backend submission could not be confirmed. Do not replay this input.');
        }
        const code = error instanceof BridgeError ? error.code : 'BRIDGE_ERROR';
        mark(code === 'DISCONNECTED' ? 'cancelled' : 'rejected', code);
        throw error;
      } finally {
        record.expires = performance.now() + retentionMs;
        delete record.pending;
      }
    };
    const pending = run();
    if (status.state === 'queued') record.pending = pending;
    return pending;
  }

  async receipt(record, operationId) {
    if (record.baseline) await record.baseline;
    const { status: { session, revision }, beforeMatches, anchor } = record;
    requireValue(revision !== null,
      'STATE_UNKNOWN', 'Input was submitted but the screen is unavailable. Do not replay.');
    return { submitted: true, session, revision, beforeMatches, anchor, ...(operationId && { operationId }) };
  }
}
