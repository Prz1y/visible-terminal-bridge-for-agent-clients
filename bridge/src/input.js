import { createHash, randomUUID } from 'node:crypto';
import { BridgeError, requireValue } from './errors.js';

const retentionMs = 5 * 60 * 1000;
const capacity = 4096;

// The session owns the map. UUID components cannot contain a slash.
function operationKey(principalId, operationId, conversationId) {
  return conversationId ? principalId + '/' + conversationId + '/' + operationId : principalId + '/' + operationId;
}

// Store a digest of the fixed field order, never the request, input, lease or screen.
function fingerprint({ lease, generation, line, text, keys, expectRevision, observe }) {
  return createHash('sha256').update(JSON.stringify([
    lease, generation, line, text, keys, expectRevision,
    observe && [observe.text, observe.timeoutMs, observe.quietMs, observe.exit],
  ])).digest('hex');
}

export function unknownOperation(session, operationId) {
  return { session, operationId, state: 'unknown', reason: null, revision: null, generation: null };
}

export class SessionInput {
  constructor(session) {
    this.session = session;
    this.tail = Promise.resolve();
    this.records = new Map();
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
    if (record?.expires <= Date.now()) this.records.delete(key);
    return { ...(this.records.get(key)?.status ?? unknownOperation(this.session.id, operationId)) };
  }

  submit(params, principalId, viewId, check, encode, signal) {
    const session = this.session;
    const operationId = params.operationId ?? randomUUID();
    const action = viewId ? 'human-input' : 'input';
    const key = operationKey(principalId, operationId, params.conversationId);
    const digest = params.operationId && fingerprint(params);
    const generation = session.control.generation;
    const decision = (outcome, reason = null) =>
      session.decision(action, principalId, outcome, reason, viewId, operationId, generation);
    if (params.operationId) {
      const old = this.records.get(key);
      if (old && !(old.expires <= Date.now())) {
        if (old.digest !== digest) {
          decision('rejected', 'OPERATION_CONFLICT');
          throw new BridgeError('OPERATION_CONFLICT', 'This operation ID was already used with different input.');
        }
        decision('duplicate');
        if (old.pending) return old.pending;
        if (old.status.state === 'submitted') return this.receipt(old.status, operationId);
        throw new BridgeError(old.status.reason, 'The previous input was not confirmed. Check operation status.');
      }
      if (this.records.size >= capacity) {
        for (const [id, record] of this.records) if (record.expires <= Date.now()) this.records.delete(id);
        if (this.records.size >= capacity) {
          decision('rejected', 'OPERATION_LIMIT');
          throw new BridgeError('OPERATION_LIMIT', 'Input receipt capacity reached. Wait for older records to expire.');
        }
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
        return await this.serialize(async () => {
          validate();
          if (!viewId) {
            // Wake a waiting agent on revocation, even if output is stalled.
            let wake;
            const revoked = new Promise(resolve => { wake = resolve; });
            const changed = control => { if (control.generation !== generation) wake(); };
            session.on('control', changed);
            signal?.addEventListener('abort', wake, { once: true });
            try {
              await Promise.race([session.pending, revoked]);
            } finally {
              session.off('control', changed);
              signal?.removeEventListener('abort', wake);
            }
          }
          const data = encode();
          validate();
          status.revision = session.revision;
          const ack = session.pty.write(data);
          mark('sent');
          await ack;
          if (!viewId && generation === session.control.generation) session.handoff = false;
          mark('submitted');
          return this.receipt(status, params.operationId);
        });
      } catch (error) {
        if (status.state === 'sent') {
          mark('unknown', 'STATE_UNKNOWN');
          throw new BridgeError('STATE_UNKNOWN', 'Backend submission could not be confirmed. Do not replay this input.');
        }
        const code = error instanceof BridgeError ? error.code : 'BRIDGE_ERROR';
        mark(code === 'DISCONNECTED' ? 'cancelled' : 'rejected', code);
        throw error;
      } finally {
        record.expires = Date.now() + retentionMs;
        delete record.pending;
      }
    };
    const pending = run();
    if (status.state === 'queued') record.pending = pending;
    return pending;
  }

  receipt({ session, revision }, operationId) {
    return { submitted: true, session, revision, ...(operationId && { operationId }) };
  }
}
