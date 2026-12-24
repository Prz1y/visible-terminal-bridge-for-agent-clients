import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { maxFrameBytes } from './protocol.js';
import { verifyPath } from './ipc.js';

const maxPageBytes = maxFrameBytes - 4096;
const segmentName = /^audit-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[1-9]\d*\.jsonl$/;

// Files are append only, freshly created under the broker's verified private
// directory. A reader sees committed entries of this instance only. The queue
// bounds both small decisions and large screens and never waits on a PTY path.
export class Audit {
  constructor(directory, identity, { metadata, recording, segmentBytes = 4194304, keep = 4 }) {
    this.directory = directory;
    this.identity = identity;
    this.segmentBytes = segmentBytes;
    this.keep = keep;
    this.status = { metadata, recording, dropped: 0, evicted: 0, error: null, pending: 0 };
    this.sequence = 0;
    this.queuedBytes = 0;
    this.files = [];
    this.tail = Promise.resolve();
    this.last = new WeakMap();
    this.bases = new WeakMap();
    this.connections = new WeakMap();
    this.gap = 0;
  }

  // Remember the first authenticated use of a session on a connection. Do
  // not store the request, parameters, credential or unscoped inventory.
  connected(context, session) {
    if (!this.status.metadata || !session) return;
    if (!context.audited) {
      context.audited = new Set();
      const connectionId = randomUUID();
      context.auditConnection = { connectionId, principalId: context.access.principalId };
      context.abort.signal.addEventListener('abort', () => {
        for (const item of context.audited) {
          this.record(item, 'connection', { ...context.auditConnection, action: 'disconnected' });
          this.connections.get(item).delete(context);
        }
        context.audited.clear();
      }, { once: true });
    }
    if (context.audited.has(session) || context.abort.signal.aborted) return;
    context.audited.add(session);
    if (!this.connections.has(session)) this.connections.set(session, new Set());
    this.connections.get(session).add(context);
    this.record(session, 'connection', { ...context.auditConnection, action: 'connected' });
  }

  watch(session) {
    if (!this.status.metadata && !this.status.recording) return;
    if (this.status.metadata) {
      session.on('decision', ({ at, action, principalId, viewId, generation, operationId, reason, outcome, conversationTag }) => {
        this.record(session, 'decision', { at, action, principalId, viewId, generation, operationId, reason, outcome,
          ...(conversationTag && { conversationTag }) });
      });
    }
    session.on('control', ({ owner, principalId, viewId, generation, disconnected, expiresAt }) => {
      this.record(session, 'control', { owner, principalId, viewId, generation, disconnected, expiresAt });
    });
    session.on('privacy', ({ active, principalId, viewId }) => {
      this.bases.delete(session);
      this.record(session, 'privacy', { action: active ? 'pause' : 'resume', principalId, viewId });
      if (!active) this.capture(session);
    });
    if (this.status.recording) session.on('paint', () => this.capture(session));
  }

  lifecycle(session, action, view, principalId = null) {
    if (!this.status.metadata && !this.status.recording) return;
    if (action === 'forgotten') {
      for (const context of this.connections.get(session) ?? []) context.audited.delete(session);
      this.connections.delete(session);
    }
    if (action === 'exited' || action === 'lost') this.capture(session);
    this.record(session, 'lifecycle', {
      action, viewId: view?.viewId ?? null, principalId: view?.principalId ?? view?.ownerId ?? principalId,
      reason: /^[A-Z0-9_]+$/.test(view?.reason) ? view.reason : null, exit: session.exit,
    });
    if (action === 'created') {
      if (session.canDisclose()) this.capture(session);
      else this.record(session, 'privacy', { action: 'pause', principalId, viewId: null });
    }
  }

  capture(session) {
    if (!this.status.recording || !session.canDisclose() || this.status.error) return;
    const since = this.bases.get(session);
    if (since === session.revision) return;
    const getScreen = base => ({
      size: { cols: session.terminal.cols, rows: session.terminal.rows },
      ...session.display.snapshot(session.revision, { structured: true, since: base }),
    });
    if (this.record(session, 'screen', { screen: getScreen(since) }, getScreen)) {
      this.bases.set(session, session.revision);
    }
  }

  drop(sequence) {
    this.status.dropped++;
    this.gap = Math.max(this.gap, sequence);
    this.bases = new WeakMap();
    return false;
  }

  record(session, event, fields, full) {
    const sequence = ++this.sequence;
    const previous = this.last.get(session) ?? null;
    this.last.set(session, sequence);
    if (this.status.error || this.status.pending >= 512) return this.drop(sequence);
    const entry = {
      version: 1, sequence, previous, at: new Date().toISOString(), ...this.identity,
      sessionId: session.id, generation: session.control.generation, event, ...fields,
    };
    let line = JSON.stringify(entry) + '\n';
    let bytes = Buffer.byteLength(line);
    const now = performance.now();
    if (!this.segment || this.segment.reserved + bytes > this.segmentBytes || now >= this.segment.rotateAt) {
      this.bases = new WeakMap();
      if (entry.screen?.incremental) {
        entry.screen = full();
        line = JSON.stringify(entry) + '\n';
        bytes = Buffer.byteLength(line);
      }
      this.segment = {
        file: path.join(this.directory, 'audit-' + this.identity.brokerInstanceId + '-' + sequence + '.jsonl'),
        rotateAt: now + 3600000, reserved: 0, entries: [],
      };
    }
    if (bytes > Math.min(this.segmentBytes, maxPageBytes) || this.queuedBytes + bytes > maxFrameBytes) {
      return this.drop(sequence);
    }
    const segment = this.segment;
    segment.reserved += bytes;
    this.queuedBytes += bytes;
    this.status.pending++;
    this.tail = this.tail.then(async () => {
      try {
        if (this.status.error) return this.drop(sequence);
        if (this.files.at(-1) !== segment) await this.rotate(segment);
        await this.handle.appendFile(line);
        segment.entries.push({ entry, bytes });
      } catch {
        // After a partial write, freeze the journal. A new instance opens
        // its own files and never appends to an uncertain last line.
        this.status.error = 'AUDIT_WRITE_FAILED';
        this.drop(sequence);
      } finally {
        this.queuedBytes -= bytes;
        this.status.pending--;
      }
    });
    return true;
  }

  async rotate(segment) {
    if (this.handle) await this.handle.close();
    else {
      // Count previously sealed segments against the same disk quota. They
      // remain available offline, never under another instance's credentials.
      for (const name of await fs.readdir(this.directory)) {
        if (!segmentName.test(name)) continue;
        const file = path.join(this.directory, name);
        await verifyPath(file, 'file');
        this.files.push({ file, entries: [], mtime: (await fs.lstat(file)).mtimeMs });
      }
      this.files.sort((a, b) => a.mtime - b.mtime);
    }
    this.handle = await fs.open(segment.file, 'wx', 0o600);
    this.files.push(segment);
    while (this.files.length > this.keep) {
      const old = this.files[0];
      await verifyPath(old.file, 'file');
      await fs.unlink(old.file);
      this.files.shift();
      if (old.entries.length) {
        this.gap = Math.max(this.gap, old.entries.at(-1).entry.sequence);
        this.status.evicted += old.entries.length;
      }
    }
  }

  query({ session, after = 0, limit = 50, recording = false, details = false }, access) {
    const entries = [];
    const result = { status: { ...this.status }, entries, next: after, more: false, gap: false };
    if (!(recording ? this.status.recording : this.status.metadata)) return result;
    result.gap = after < this.gap || after > this.sequence;
    let used = 0;
    for (const file of this.files) {
      for (const { entry, bytes } of file.entries) {
        if (entry.sessionId !== session || entry.sequence <= after || !recording && entry.event === 'screen') continue;
        if (entries.length === limit || used + bytes > maxPageBytes) {
          result.more = true;
          return result;
        }
        used += bytes;
        const hideView = entry.viewId && access.views !== '*' && !access.views.includes(entry.viewId) &&
          entry.principalId !== access.principalId;
        let visible = hideView ? { ...entry, viewId: null } : entry;
        if (!details && entry.conversationTag) {
          visible = { ...visible };
          delete visible.conversationTag;
        }
        entries.push(visible);
        result.next = entry.sequence;
      }
    }
    return result;
  }

  async close() {
    await this.tail;
    await this.handle?.close();
  }
}
