import { countOccurrences, ScreenState, styledLine, textLine } from './screen.js';
import { EventEmitter } from 'node:events';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { startPty } from './pty.js';
import { SessionInput } from './input.js';
import { OutputBuffer } from './output.js';
import xterm from '@xterm/headless';
import { BridgeError, requireValue } from './errors.js';

const { Terminal } = xterm;
const MAX_PENDING_OUTPUT = 1024 * 1024;
const defaultLeaseMs = 300000;
const auditKey = randomBytes(32);

function validateObservation(options) {
  requireValue(options && typeof options === 'object' && !Array.isArray(options) &&
    Object.keys(options).every(key => ['text', 'timeoutMs', 'quietMs', 'exit', 'afterEcho', 'settleQuietMs'].includes(key)),
  'INVALID_WAIT', 'Specify observation options: text, quietMs or exit, and timeoutMs.');
  const { text, timeoutMs = 10000, quietMs, exit, afterEcho, settleQuietMs } = options;
  requireValue(exit === undefined || exit === true && text === undefined && quietMs === undefined,
    'INVALID_WAIT', 'Use exit alone to observe process termination.');
  requireValue(text === undefined || typeof text === 'string' && text.length > 0,
    'INVALID_WAIT', 'Expected text must be nonempty.');
  requireValue(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 300000,
    'INVALID_WAIT', 'Wait timeout must be between 1 and 300000 milliseconds.');
  requireValue(quietMs === undefined || text === undefined && Number.isInteger(quietMs) &&
    quietMs > 0 && quietMs < timeoutMs,
  'INVALID_WAIT', 'Use either text or a positive quiet interval shorter than the timeout.');
  requireValue(afterEcho === undefined || text !== undefined && typeof afterEcho === 'boolean',
    'INVALID_WAIT', 'Use afterEcho only with text observation.');
  requireValue(settleQuietMs === undefined || text !== undefined && Number.isInteger(settleQuietMs) &&
    settleQuietMs >= 100 && settleQuietMs <= 2000,
  'INVALID_WAIT', 'Use settleQuietMs (100 to 2000 ms) only with text observation.');
}

export function validateSize(cols, rows) {
  requireValue(Number.isInteger(cols) && cols >= 2 && cols <= 1000 &&
    Number.isInteger(rows) && rows >= 1 && rows <= 500,
  'INVALID_SIZE', 'Invalid terminal dimensions.');
}

function keySequence(name, modes) {
  const key = String(name).toLowerCase().replaceAll('+', '-');
  const cursorPrefix = modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[';
  const known = {
    enter: '\r', tab: '\t', escape: '\x1b', esc: '\x1b', backspace: '\x7f',
    up: `${cursorPrefix}A`, down: `${cursorPrefix}B`, right: `${cursorPrefix}C`, left: `${cursorPrefix}D`,
    home: `${cursorPrefix}H`, end: `${cursorPrefix}F`, delete: '\x1b[3~',
    insert: '\x1b[2~', pageup: '\x1b[5~', pagedown: '\x1b[6~',
    f1: '\x1bOP', f2: '\x1bOQ', f3: '\x1bOR', f4: '\x1bOS',
    f5: '\x1b[15~', f6: '\x1b[17~', f7: '\x1b[18~', f8: '\x1b[19~',
    f9: '\x1b[20~', f10: '\x1b[21~', f11: '\x1b[23~', f12: '\x1b[24~',
  };
  if (Object.hasOwn(known, key)) return known[key];
  if (/^ctrl-[a-z]$/.test(key)) return String.fromCharCode(key.charCodeAt(5) - 96);
  throw new BridgeError('UNKNOWN_KEY', 'Unknown terminal key.');
}

export class TerminalSession extends EventEmitter {
  constructor({ name, program, cols = 100, rows = 30, envRecipient = null, captureOutput = false }) {
    super();
    validateSize(cols, rows);
    this.id = randomUUID();
    this.name = name || this.id.slice(0, 8);
    this.program = program;
    this.status = 'running';
    this.exit = null;
    this.createdAt = new Date().toISOString();
    this.exitedAt = null;
    this.lostAt = null;
    this.envRecipient = envRecipient;
    this.privateView = null;
    this.privacyEpoch = 0;
    this.control = { owner: 'available', agent: null, principalId: null, generation: 0,
      expiresAt: null, viewId: null, disconnected: false, private: false };
    this.lease = null;
    this.input = new SessionInput(this);
    if (captureOutput) this.output = new OutputBuffer();
    this.on('state', (transition, view) => {
      if (view && ['detached', 'view-failed'].includes(transition) && this.control.viewId === view.viewId) {
        const { principalId, viewId } = this.control;
        this.setControl('human', { principalId, viewId, disconnected: true });
        this.decision('disconnect', principalId, 'accepted', { reason: 'DISCONNECTED', viewId });
      }
    });
    this.revision = 0;
    this.terminal = new Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
    this.pending = Promise.resolve();
    this.pendingBytes = 0;
    this.outputPaused = false;
    this.frameTimer = null;
    this.display = new ScreenState(this.terminal);
    this.terminal.onData(data => {
      if (this.status === 'running') this.input.serialize(() => {
        if (this.status === 'running') return this.pty.write(data);
      }).catch(() => {});
    });
  }

  async start(options, backend = startPty) {
    this.recoveryMs = options.recovery?.milliseconds ?? 0;
    let earlyExit;
    const finish = exit => {
      if (this.ended || this.disposed) return;
      // A short-lived program can finish before the PID promise settles.
      // A null exit is a real loss notification, not a missing notification.
      if (!this.pid) { earlyExit = exit; return; }
      this.ended = true;
      if (exit) this.exitedAt = new Date().toISOString();
      else this.lostAt = new Date().toISOString();
      const closing = this.status === 'closing';
      this.status = 'closing';
      if (!closing) this.emit('state', 'closing');
      this.revoke(this.control.principalId, exit ? 'SESSION_EXITED' : 'SESSION_LOST');
      if (this.control.owner !== 'available') this.setControl('available');
      this.pending.then(() => {
        this.pty = null;
        this.exit = exit;
        this.status = exit ? 'exited' : 'lost';
        this.input.dispose();
        this.emit('screen');
        this.scheduleFrame();
        this.emit(exit ? 'exit' : 'lost', this.info());
        this.emit('end');
      });
    };
    this.pty = backend({ program: this.program, ...options }, data => this.enqueueOutput(data), finish);
    this.pid = await this.pty.started;
    if (earlyExit !== undefined) finish(earlyExit);
  }

  // The running program may still contain unfinished input. A fresh local
  // operator must inspect it before exposing anything to a new viewer.
  async adopt(terminal) {
    this.privateView = { principalId: null, viewId: null, freshOutput: false };
    this.setControl('human', { disconnected: true });
    await this.start({}, (_, onData, onEnd) => {
      terminal.onData(onData);
      terminal.onExit(onEnd);
      return {
        started: Promise.resolve(terminal.pid),
        pause: () => terminal.pause(), resume: () => terminal.resume(),
        write: async data => terminal.write(data),
        resize: async (cols, rows) => terminal.resize(cols, rows),
        close: async () => terminal.kill(),
      };
    });
  }

  enqueueOutput(data) {
    if (this.output && !this.isPrivate()) this.output.append(data);
    if (this.privateView) this.privateView.freshOutput = true;
    const bytes = Buffer.byteLength(data);
    this.pendingBytes += bytes;
    if (!this.outputPaused && this.pendingBytes > MAX_PENDING_OUTPUT) {
      this.pty.pause();
      this.outputPaused = true;
    }
    this.pending = this.pending.then(() => new Promise(resolve => this.terminal.write(data, resolve)))
      .then(() => {
        this.pendingBytes -= bytes;
        this.revision++;
        if (this.outputPaused && this.pendingBytes < MAX_PENDING_OUTPUT / 4) {
          this.pty.resume();
          this.outputPaused = false;
        }
        this.emit('screen');
        this.scheduleFrame();
      });
  }

  info() {
    this.expire();
    return {
      id: this.id, name: this.name, pid: this.pid, program: this.program,
      createdAt: this.createdAt, exitedAt: this.exitedAt, lostAt: this.lostAt,
      sshConnection: 'unknown', remoteTask: 'unknown', private: this.isPrivate(),
      status: this.status, exit: this.exit, size: { cols: this.terminal.cols, rows: this.terminal.rows },
      control: { ...this.control },
    };
  }

  ensureRunning() {
    requireValue(this.status !== 'lost', 'SESSION_LOST', 'The PTY owner was lost. Process outcome is unknown.');
    requireValue(this.status !== 'closing', 'SESSION_CLOSING', 'The terminal session is closing.');
    requireValue(this.status === 'running', 'SESSION_EXITED', 'The terminal session is no longer running.');
  }

  isPrivate() {
    return Boolean(this.privateView || this.envRecipient);
  }

  // Call with no context for recording, indexing and other public consumers.
  // Even the operator cannot use snapshot/history during interactive privacy.
  canDisclose(context, viewId) {
    const access = context?.access;
    if (this.privateView) {
      return Boolean(access?.permissions.includes('private-input') &&
        access.principalId === this.privateView.principalId && viewId === this.privateView.viewId &&
        context.viewer?.viewId === viewId && !this.control.disconnected);
    }
    return !this.envRecipient || access?.principalId === this.envRecipient || access?.role === 'control';
  }

  requireDisclosure(context, viewId) {
    requireValue(this.canDisclose(context, viewId), 'PRIVATE_SESSION', 'This session is restricted to a private viewer or recipient.');
  }

  async disclose(context, read) {
    this.requireDisclosure(context);
    const epoch = this.privacyEpoch;
    const result = await read();
    requireValue(this.privacyEpoch === epoch, 'PRIVATE_SESSION', 'Privacy changed while waiting. Read a fresh screen.');
    this.requireDisclosure(context);
    return result;
  }

  authorizeViewer(context, viewId) {
    const { principalId, permissions, role } = context.access;
    const epoch = this.privacyEpoch;
    const privateView = this.privateView;
    const previousControl = this.control;
    const recovering = privateView && previousControl.disconnected && permissions.includes('private-input') &&
      (privateView.principalId === principalId || role === 'control');
    if (!recovering) this.requireDisclosure(context, viewId);

    // Checking eligibility must not transfer ownership before the initial
    // frame is ready. Commit the claim only when disclosing that frame.
    return frame => {
      requireValue(this.privacyEpoch === epoch, 'PRIVATE_SESSION', 'Privacy changed while attaching.');
      if (recovering) {
        requireValue(this.privateView === privateView && this.control === previousControl,
          'PRIVATE_SESSION', 'The private viewer changed while attaching.');
      }
      // Output or exit may arrive while the prepared frame is still awaiting
      // disclosure. Listeners are not bound until this check succeeds.
      if (frame.revision !== this.revision || frame.status !== this.status) frame = this.frame();
      if (recovering) {
        Object.assign(privateView, { principalId, viewId });
        this.setControl('human', { principalId, viewId });
        this.decision('takeover', principalId, 'accepted', { reason: 'RECOVERED', viewId });
      }
      this.requireDisclosure(context, viewId);
      return { ...frame, control: { ...this.control } };
    };
  }

  async privacy(context, viewId, active, validate) {
    const { principalId } = context.access;
    this.ensureRunning();
    this.requireDisclosure(context, viewId);
    if (active) {
      if (this.privateView) return { ...this.control };
      this.takeover(principalId, viewId, false);
      this.privateView = { principalId, viewId, freshOutput: false };
      return this.privacyChanged(principalId, viewId);
    }
    requireValue(this.privateView, 'PRIVATE_SESSION', 'Private input is not active.');
    const { generation } = this.control;
    // Keep the transition in the same queue as writes. A later private
    // keystroke must not pass validation during the final screen check.
    return this.input.serialize(async () => {
      // Acknowledging old keystrokes cannot prove the program has finished
      // printing. Require explicit operator confirmation and a fresh, empty
      // normal screen with no recoverable rows on either xterm buffer.
      await this.pending;
      validate();
      this.checkHuman(principalId, viewId, generation);
      const { active: visible, normal, alternate } = this.terminal.buffer;
      const empty = buffer => {
        const scratch = buffer.getNullCell();
        for (let i = 0; i < buffer.length; i++) {
          const line = buffer.getLine(i);
          if (line && textLine(line, scratch)) return false;
        }
        return true;
      };
      requireValue(!this.pendingBytes && this.privateView.freshOutput &&
        visible.type === 'normal' && empty(normal) && empty(alternate),
      'PRIVATE_RESIDUE', 'Keep private mode until the trusted program has cleared both screens and history.');
      this.privateView = null;
      return this.privacyChanged(principalId, viewId);
    });
  }

  privacyChanged(principalId, viewId) {
    this.privacyEpoch++;
    this.output?.clear();
    this.display.clear();
    this.setControl('human', { principalId, viewId });
    this.emit('privacy', { active: this.isPrivate(), principalId, viewId });
    this.decision('private', principalId, 'accepted', { reason: this.privateView ? 'START' : 'END', viewId });
    this.scheduleFrame();
    return { ...this.control };
  }

  decision(action, principalId, outcome, { reason = null, viewId = null, operationId = null,
    generation = this.control.generation, conversationId } = {}) {
    if (!this.listenerCount('decision')) return;
    const entry = { at: new Date().toISOString(), sessionId: this.id, action, principalId,
      viewId, generation, operationId, reason, outcome };
    // Allow correlation only within this broker, principal and session.
    // A conversation UUID is a client binding and must never reach logs.
    if (conversationId) entry.conversationTag = createHmac('sha256', auditKey)
      .update(this.id + '/' + principalId + '/' + conversationId).digest('hex').slice(0, 16);
    this.emit('decision', entry);
  }

  setControl(owner, { agent = null, principalId = null, viewId = null, disconnected = false, ttlMs, conversationId } = {}) {
    clearTimeout(this.leaseTimer);
    this.control = { owner, agent, principalId, viewId, disconnected, expiresAt: null, private: Boolean(this.privateView),
      generation: this.control.generation + 1 };
    // A PTY can retain an unfinished edit across *any* change of owner.
    // Only the very first writer has no previous input context to inspect.
    this.lease = owner === 'agent'
      ? { token: randomUUID(), conversationId, observed: this.control.generation === 1 } : null;
    if (this.lease) this.setDeadline(ttlMs);
    this.emit('control', { ...this.control });
  }

  setDeadline(ttlMs = defaultLeaseMs) {
    clearTimeout(this.leaseTimer);
    // UTC is for display. A clock correction must not extend a writer's lease.
    this.deadline = performance.now() + ttlMs;
    this.control.expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const wake = () => {
      if (!this.lease) return;
      const remaining = this.deadline - performance.now();
      if (remaining > 0) this.leaseTimer = setTimeout(wake, Math.ceil(remaining)).unref();
      else this.expire();
    };
    this.leaseTimer = setTimeout(wake, ttlMs).unref();
  }

  expire() {
    if (!this.lease || performance.now() < this.deadline) return;
    const { principalId } = this.control;
    this.decision('expire', principalId, 'accepted', { reason: 'EXPIRED', conversationId: this.lease.conversationId });
    this.setControl('available');
  }

  revoke(principalId, reason) {
    if (this.control.owner !== 'agent' || this.control.principalId !== principalId) return;
    this.decision('revoke', principalId, 'accepted', { reason, conversationId: this.lease.conversationId });
    this.setControl('available');
  }

  acquire(agent, principalId, ttlMs, conversationId) {
    this.ensureRunning();
    this.expire();
    requireValue(typeof agent === 'string' && agent.trim().length > 0,
      'INVALID_AGENT', 'An agent name is required.');
    if (this.control.owner === 'human') {
      throw new BridgeError('HUMAN_CONTROL', 'The human has control. Wait for an explicit handoff.');
    }
    // Multiple conversations can use the same grant, label and MCP server.
    // Only the original successful acquisition may return the token.
    requireValue(this.control.owner === 'available', 'AGENT_CONTROL',
      'Input is leased. Renew with the original lease or wait for a handoff or expiry.');
    this.setControl('agent', { agent, principalId, ttlMs, conversationId });
    this.decision('acquire', principalId, 'accepted', { conversationId });
    return { session: this.id, lease: this.lease.token, control: { ...this.control } };
  }

  checkLease(lease, principalId, generation, conversationId) {
    this.ensureRunning();
    this.expire();
    requireValue(this.control.owner === 'agent' && typeof lease === 'string' && lease === this.lease.token &&
      (generation === undefined || generation === this.control.generation),
    'LEASE_REVOKED', 'The agent input lease is no longer valid. Read the session state before continuing.');
    requireValue(this.control.principalId === principalId && this.lease.conversationId === conversationId,
      'AGENT_CONTROL', 'This lease belongs to another principal or conversation.');
  }

  renew({ lease, generation, ttlMs, conversationId }, principalId) {
    this.checkLease(lease, principalId, generation, conversationId);
    this.setDeadline(ttlMs);
    this.emit('control', { ...this.control });
    this.decision('renew', principalId, 'accepted', { conversationId });
    return { ...this.control };
  }

  release(lease, principalId, conversationId) {
    this.checkLease(lease, principalId, undefined, conversationId);
    this.decision('release', principalId, 'accepted', { conversationId });
    this.setControl('available');
    return { ...this.control };
  }

  takeover(principalId, viewId, explicit = true) {
    this.ensureRunning();
    requireValue(!this.privateView || this.privateView.viewId === viewId && this.privateView.principalId === principalId,
      'PRIVATE_SESSION', 'Private input belongs to another viewer.');
    this.expire();
    const { owner, viewId: writer, principalId: previous } = this.control;
    if (owner === 'human' && writer === viewId && previous === principalId && !this.control.disconnected) {
      return { ...this.control };
    }
    requireValue(explicit || owner !== 'human', 'HUMAN_CONTROL', 'Another human view holds control. Use explicit takeover.');
    if (owner === 'agent') this.decision('revoke', previous, 'accepted',
      { reason: 'HUMAN_CONTROL', conversationId: this.lease.conversationId });
    this.setControl('human', { principalId, viewId });
    this.decision('takeover', principalId, 'accepted', { viewId });
    return { ...this.control };
  }

  checkHuman(principalId, viewId, generation) {
    this.ensureRunning();
    requireValue(this.control.owner === 'human' && this.control.principalId === principalId &&
      this.control.viewId === viewId && !this.control.disconnected && this.control.generation === generation,
    'HUMAN_CONTROL', 'Only the current human view may write or hand off.');
  }

  grant(principalId, viewId, validate) {
    requireValue(!this.privateView, 'PRIVATE_SESSION', 'End private input before handing off.');
    const { generation } = this.control;
    this.checkHuman(principalId, viewId, generation);
    // Preserve the input order of a final chunk followed by Ctrl+] g.
    return this.input.serialize(() => {
      validate();
      this.checkHuman(principalId, viewId, generation);
      this.setControl('available');
      this.decision('grant', principalId, 'accepted', { viewId });
      return { ...this.control };
    });
  }

  observed(principalId, control, conversationId) {
    if (control.owner === 'agent' && control.principalId === principalId &&
        control.generation === this.control.generation && this.lease.conversationId === conversationId &&
        !this.input.writing) {
      this.lease.observed = true;
    }
  }

  humanInput(data, principalId, viewId, signal, validate, privateInput = false) {
    requireValue(typeof data === 'string' && data.length > 0, 'INVALID_INPUT', 'Human input is empty.');
    try {
      requireValue(privateInput === Boolean(this.privateView), 'PRIVATE_SESSION', 'Private input state changed. Confirm the viewer state.');
      this.takeover(principalId, viewId, false);
    } catch (error) {
      this.decision('human-input', principalId, 'rejected', { reason: error.code, viewId });
      throw error;
    }
    return this.input.submit({}, principalId, viewId, generation => {
      validate();
      this.checkHuman(principalId, viewId, generation);
    }, () => {
      if (this.privateView && privateInput) this.privateView.freshOutput = false;
      return data;
    }, signal);
  }

  async agentInput(params, signal, principalId, validate) {
    const { lease, text, line, keys, expectRevision, observe } = params;
    const check = generation => {
      validate();
      this.checkLease(lease, principalId, params.generation ?? generation, params.conversationId);
      requireValue(this.lease.observed, 'SCREEN_REQUIRED',
        'Read the current screen under this lease and check for unfinished input before writing.');
      requireValue(expectRevision === undefined || expectRevision === this.revision,
        'SCREEN_CHANGED', 'The screen changed. Read it again before sending input.');
    };
    const encode = () => {
      const actions = [text !== undefined, line !== undefined, keys !== undefined].filter(Boolean).length;
      requireValue(actions === 1, 'INVALID_INPUT', 'Specify exactly one of text, line, or keys.');
      if (observe !== undefined) validateObservation(observe);
      if (line !== undefined) {
        requireValue(typeof line === 'string' && !/[\r\n]/.test(line), 'INVALID_INPUT', 'Line input must be one command without a newline.');
        return line + '\r';
      }
      if (keys !== undefined) {
        requireValue(Array.isArray(keys) && keys.length > 0, 'INVALID_INPUT', 'Specify one or more named keys.');
        return keys.map(key => keySequence(key, this.terminal.modes)).join('');
      }
      requireValue(typeof text === 'string', 'INVALID_INPUT', 'Text input must be a string.');
      return text;
    };
    const source = typeof line === 'string' ? line : typeof text === 'string' ? text : '';
    const echoHits = observe?.afterEcho && typeof observe.text === 'string'
      ? countOccurrences(source, observe.text) : 0;
    const { beforeMatches, anchor, ...receipt } = await this.input.submit(
      params, principalId, null, check, encode, signal, echoHits);
    if (observe === undefined) return receipt;
    // From here on the operation is read-only, even if ownership changes.
    const beforeRevision = receipt.revision;
    try {
      const result = await this.observeScreen(observe, beforeRevision, signal,
        params.preferDelta && expectRevision === beforeRevision, beforeMatches, { anchor, echoHits });
      return { ...receipt, beforeRevision, ...result };
    } finally {
      if (!params.operationId && anchor?.marker) {
        anchor.marker.dispose();
        anchor.marker = null;
      } else if (anchor?.marker) {
        this.input.sweep();
      }
    }
  }

  async resize(cols, rows) {
    this.ensureRunning();
    validateSize(cols, rows);
    // Keep concurrent resizes and subsequent output in screen order. A
    // rejected resize must neither change the grid nor poison later writes.
    const resized = this.pending.then(async () => {
      this.ensureRunning();
      if (cols === this.terminal.cols && rows === this.terminal.rows) return;
      await this.pty.resize(cols, rows);
      this.terminal.resize(cols, rows);
      this.display.clear();
      this.revision++;
      this.emit('screen');
      this.scheduleFrame();
    });
    this.pending = resized.catch(() => {});
    return resized;
  }

  screen(since) {
    const result = this.readSnapshot({ since, preferDelta: since !== undefined });
    if (!result.incremental) delete result.incremental;
    return result;
  }

  readSnapshot(options) {
    return { ...this.info(), ...this.display.snapshot(this.revision, options) };
  }

  async snapshot(options = {}) {
    await this.pending;
    requireValue(!this.privateView, 'PRIVATE_SESSION', 'Private interaction cannot be captured in a snapshot.');
    const { history = 0 } = options;
    requireValue(Number.isInteger(history) && history >= 0 && history <= 1000,
      'INVALID_HISTORY', 'History must be between 0 and 1000 lines.');
    return this.readSnapshot(options);
  }

  async waitFor({ text, timeoutMs, afterRevision, preferDelta }, signal) {
    requireValue(text !== undefined, 'INVALID_WAIT', 'Expected text must be nonempty.');
    validateObservation({ text, timeoutMs });
    await this.pending;
    const { reason, snapshot } = await this.observeScreen({ text, timeoutMs }, afterRevision, signal, preferDelta);
    return { matched: reason === 'matched', reason: reason.replace('session-', ''), snapshot };
  }

  observeScreen({ text, timeoutMs = 10000, quietMs, exit, afterEcho, settleQuietMs }, afterRevision, signal,
    preferDelta = false, beforeMatches, { anchor, echoHits = 0 } = {}) {
    requireValue(!this.privateView, 'PRIVATE_SESSION', 'Private interaction cannot be observed.');
    // A later revision can be a cursor blink or an unrelated redraw. Count
    // visible occurrences so scrolling a previous result cannot match it again.
    // When the base was evicted, require a new appearance from here onward.
    if (text !== undefined && afterRevision !== undefined) {
      beforeMatches ??= this.display.matchCount(afterRevision, text, true) ??
        this.display.matchCount(this.revision, text);
    }
    let echoBaseline = anchor ? anchor.baseline : (beforeMatches ?? 0);
    let matched = false;
    return new Promise((resolve, reject) => {
      let timer, quietTimer;
      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(quietTimer);
        this.off('screen', check);
        this.off('privacy', restricted);
        signal?.removeEventListener('abort', abort);
      };
      const finish = reason => {
        cleanup();
        resolve({ reason, snapshot: this.screen(preferDelta ? afterRevision : undefined) });
      };
      const check = () => {
        clearTimeout(quietTimer);
        const changed = afterRevision === undefined || this.revision > afterRevision;
        if (text !== undefined) {
          if (!matched) {
            let hit = false;
            if (afterEcho && echoHits > 0) {
              if (anchor?.matched) {
                hit = true;
              } else {
                const probe = this.display.matchCountAfterAnchor(anchor, this.revision, text);
                if (probe.evicted) {
                  hit = changed && probe.count > 0;
                } else {
                  hit = changed && probe.count > echoBaseline + echoHits;
                  if (!hit && probe.count < echoBaseline) echoBaseline = probe.count;
                }
              }
            } else {
              const count = this.display.matchCount(this.revision, text);
              hit = changed && count > (beforeMatches ?? 0);
              beforeMatches = count;
            }
            if (hit) {
              if (anchor) {
                anchor.matched = true;
                if (anchor.marker) {
                  anchor.marker.dispose();
                  anchor.marker = null;
                }
              }
              if (!settleQuietMs) return finish('matched');
              matched = true;
            }
          }
          if (matched) {
            if (this.status === 'exited' || this.status === 'lost') return finish('matched');
            quietTimer = setTimeout(() => finish('matched'), settleQuietMs);
            return;
          }
        }
        if (this.status === 'exited') {
          finish('session-exited');
        } else if (this.status === 'lost') {
          finish('session-lost');
        } else if (changed && text === undefined && !exit) {
          if (quietMs) quietTimer = setTimeout(() => finish('quiet'), quietMs);
          else finish('observed');
        }
      };
      const abort = () => {
        cleanup();
        reject(new BridgeError('DISCONNECTED', 'The client stopped waiting.'));
      };
      const restricted = () => {
        cleanup();
        reject(new BridgeError('PRIVATE_SESSION', 'The session became private. Check input status separately.'));
      };
      this.on('screen', check);
      this.once('privacy', restricted);
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => finish(matched ? 'matched' : 'timeout'), timeoutMs);
      if (signal?.aborted) abort();
      else check();
    });
  }

  frame() {
    const { lines, ...display } = this.display.read(this.revision, true);
    return { ...this.info(), ...display, rows: display.grid.map(row => styledLine(row)) };
  }

  async currentFrame() {
    await this.pending;
    return this.frame();
  }

  scheduleFrame() {
    if (this.frameTimer || !this.listenerCount('frame') && !this.listenerCount('paint')) return;
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null;
      this.emit('paint');
      if (this.listenerCount('frame')) this.emit('frame', this.frame());
    }, 25);
  }

  async close() {
    if (this.status === 'running' || this.status === 'closing') {
      await new Promise((resolve, reject) => {
        const finish = error => {
          clearTimeout(timer);
          this.off('end', finish);
          this.off('closeError', finish);
          if (error) reject(error);
          else resolve();
        };
        const timer = setTimeout(finish, 5000);
        this.once('end', finish);
        this.once('closeError', finish);
        if (this.status === 'running') {
          this.closeRequested = true;
          this.status = 'closing';
          this.emit('state', 'closing');
          this.pty.close().catch(error => {
            if (this.ended) return;
            this.status = 'running';
            this.closeRequested = false;
            this.emit('state', 'close-failed');
            this.emit('closeError', error);
          });
        }
      });
    }
    return { ...this.info(), pending: this.status === 'closing' };
  }

  dispose() {
    this.disposed = true;
    this.input.dispose();
    this.output?.clear();
    this.emit('dispose');
    this.display.clear();
    clearTimeout(this.leaseTimer);
    clearTimeout(this.frameTimer);
    this.terminal.dispose();
    this.removeAllListeners();
  }
}
