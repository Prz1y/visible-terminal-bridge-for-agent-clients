import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { startPty } from './pty.js';
import { SessionInput } from './input.js';
import xterm from '@xterm/headless';
import { BridgeError, requireValue } from './errors.js';

const { Terminal } = xterm;
const MAX_PENDING_OUTPUT = 1024 * 1024;
const SNAPSHOT_LIMIT = 8;
const defaultLeaseMs = 300000;

function validateObservation(options) {
  requireValue(options && typeof options === 'object' && !Array.isArray(options) &&
    Object.keys(options).every(key => ['text', 'timeoutMs', 'quietMs', 'exit'].includes(key)),
  'INVALID_WAIT', 'Specify observation options: text, quietMs or exit, and timeoutMs.');
  const { text, timeoutMs = 10000, quietMs, exit } = options;
  requireValue(exit === undefined || exit === true && text === undefined && quietMs === undefined,
    'INVALID_WAIT', 'Use exit alone to observe process termination.');
  requireValue(text === undefined || typeof text === 'string' && text.length > 0,
    'INVALID_WAIT', 'Expected text must be nonempty.');
  requireValue(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 300000,
    'INVALID_WAIT', 'Wait timeout must be between 1 and 300000 milliseconds.');
  requireValue(quietMs === undefined || text === undefined && Number.isInteger(quietMs) &&
    quietMs > 0 && quietMs < timeoutMs,
  'INVALID_WAIT', 'Use either text or a positive quiet interval shorter than the timeout.');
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

function cellColor(cell, foreground) {
  const prefix = foreground ? 38 : 48;
  const rgb = foreground ? cell.isFgRGB() : cell.isBgRGB();
  const palette = foreground ? cell.isFgPalette() : cell.isBgPalette();
  const value = foreground ? cell.getFgColor() : cell.getBgColor();
  if (rgb) return `${prefix};2;${value >> 16 & 255};${value >> 8 & 255};${value & 255}`;
  if (palette) return `${prefix};5;${value}`;
  return foreground ? '39' : '49';
}

function cellStyle(cell) {
  const codes = ['0'];
  if (!cell) return codes.join(';');
  if (cell.isBold()) codes.push('1');
  if (cell.isDim()) codes.push('2');
  if (cell.isItalic()) codes.push('3');
  if (cell.isUnderline()) codes.push('4');
  if (cell.isBlink()) codes.push('5');
  if (cell.isInverse()) codes.push('7');
  if (cell.isInvisible()) codes.push('8');
  if (cell.isStrikethrough()) codes.push('9');
  codes.push(cellColor(cell, true), cellColor(cell, false));
  return codes.join(';');
}

// Render the parsed cells, not the application's raw terminal queries. This
// lets the headless terminal answer device queries without a human viewer's
// terminal producing a duplicate reply that would look like human keystrokes.
function styledLine(line, columns) {
  let text = '';
  let previousStyle = '';
  for (let column = 0; column < columns; column++) {
    const cell = line?.getCell(column);
    if (cell?.getWidth() === 0) continue;
    const style = cellStyle(cell);
    if (style !== previousStyle) {
      text += `\x1b[${style}m`;
      previousStyle = style;
    }
    text += (cell?.getChars() || ' ').replace(/[\x00-\x1f\x7f]/g, '\ufffd');
  }
  return `${text}\x1b[0m`;
}

export class TerminalSession extends EventEmitter {
  constructor({ name, program, cols = 100, rows = 30, envRecipient = null }) {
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
    this.on('state', (transition, view) => {
      if (view && ['detached', 'view-failed'].includes(transition) && this.control.viewId === view.viewId) {
        const { principalId, viewId } = this.control;
        this.setControl('human', { principalId, viewId, disconnected: true });
        this.decision('disconnect', principalId, 'accepted', 'DISCONNECTED', viewId);
      }
    });
    this.revision = 0;
    this.terminal = new Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
    this.pending = Promise.resolve();
    this.pendingBytes = 0;
    this.outputPaused = false;
    this.frameTimer = null;
    this.snapshots = new Map();
    this.terminal.onData(data => {
      if (this.status === 'running') this.input.serialize(() => {
        if (this.status === 'running') return this.pty.write(data);
      }).catch(() => {});
    });
  }

  async start({ args, cwd, env, cols, rows }) {
    this.pty = startPty({ program: this.program, args, cwd, env, cols, rows }, data => this.enqueueOutput(data), exit => {
      if (!this.pid) return;
      this.ended = true;
      if (exit) this.exitedAt = new Date().toISOString();
      else this.lostAt = new Date().toISOString();
      if (this.status !== 'closing') this.emit('state', 'closing');
      this.status = 'closing';
      this.revoke(this.control.principalId, exit ? 'SESSION_EXITED' : 'SESSION_LOST');
      if (this.control.owner !== 'available') this.setControl('available');
      this.pending.then(() => {
        this.pty = null;
        this.exit = exit;
        this.status = exit ? 'exited' : 'lost';
        this.emit('screen');
        this.scheduleFrame();
        this.emit(exit ? 'exit' : 'lost', this.info());
        this.emit('end');
      });
    });
    this.pid = await this.pty.started;
  }

  enqueueOutput(data) {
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
    if (this.privateView && this.control.disconnected && permissions.includes('private-input') &&
        (this.privateView.principalId === principalId || role === 'control')) {
      Object.assign(this.privateView, { principalId, viewId });
      this.setControl('human', { principalId, viewId });
      this.decision('takeover', principalId, 'accepted', 'RECOVERED', viewId);
    }
    this.requireDisclosure(context, viewId);
  }

  async privacy(context, viewId, active, validate) {
    const { principalId } = context.access;
    this.ensureRunning();
    this.requireDisclosure(context, viewId);
    if (active) {
      if (this.privateView) return { ...this.control };
      this.takeover(principalId, viewId, false);
      this.privateView = { principalId, viewId, freshOutput: false };
    } else {
      requireValue(this.privateView, 'PRIVATE_SESSION', 'Private input is not active.');
      const { generation } = this.control;
      // Acknowledging old keystrokes cannot prove the program has finished
      // printing. Require explicit operator confirmation and a fresh, empty
      // normal screen with no recoverable rows on either xterm buffer.
      await this.input.tail;
      await this.pending;
      validate();
      this.checkHuman(principalId, viewId, generation);
      const { active: visible, normal, alternate } = this.terminal.buffer;
      const empty = buffer => {
        for (let i = 0; i < buffer.length; i++) {
          if (buffer.getLine(i)?.translateToString(true)) return false;
        }
        return true;
      };
      requireValue(!this.pendingBytes && this.privateView.freshOutput &&
        visible.type === 'normal' && empty(normal) && empty(alternate),
      'PRIVATE_RESIDUE', 'Keep private mode until the trusted program has cleared both screens and history.');
      this.privateView = null;
    }
    this.privacyEpoch++;
    this.snapshots.clear();
    this.setControl('human', { principalId, viewId });
    this.emit('privacy', { active: this.isPrivate(), principalId, viewId });
    this.decision('private', principalId, 'accepted', active ? 'START' : 'END', viewId);
    this.scheduleFrame();
    return { ...this.control };
  }

  decision(action, principalId, outcome, reason = null, viewId = null, operationId = null,
    generation = this.control.generation) {
    this.emit('decision', { at: new Date().toISOString(), sessionId: this.id, action, principalId,
      viewId, generation, operationId, reason, outcome });
  }

  setControl(owner, { agent = null, principalId = null, viewId = null, disconnected = false, ttlMs } = {}) {
    clearTimeout(this.leaseTimer);
    this.control = { owner, agent, principalId, viewId, disconnected, expiresAt: null, private: Boolean(this.privateView),
      generation: this.control.generation + 1 };
    this.lease = owner === 'agent' ? randomUUID() : null;
    if (this.lease) this.setDeadline(ttlMs);
    this.emit('control', { ...this.control });
  }

  setDeadline(ttlMs = defaultLeaseMs) {
    clearTimeout(this.leaseTimer);
    this.deadline = Date.now() + ttlMs;
    this.control.expiresAt = new Date(this.deadline).toISOString();
    this.leaseTimer = setTimeout(() => this.expire(), ttlMs).unref();
  }

  expire() {
    if (!this.lease || Date.now() < this.deadline) return;
    const { principalId } = this.control;
    this.setControl('available');
    this.decision('expire', principalId, 'accepted', 'EXPIRED');
  }

  revoke(principalId, reason) {
    if (this.control.owner !== 'agent' || this.control.principalId !== principalId) return;
    this.setControl('available');
    this.decision('revoke', principalId, 'accepted', reason);
  }

  acquire(agent, principalId, ttlMs) {
    this.ensureRunning();
    this.expire();
    requireValue(typeof agent === 'string' && agent.trim().length > 0,
      'INVALID_AGENT', 'An agent name is required.');
    if (this.control.owner === 'human') {
      throw new BridgeError('HUMAN_CONTROL', 'The human has control. Wait for an explicit handoff.');
    }
    if (this.control.owner === 'agent' && (this.control.principalId !== principalId || this.control.agent !== agent)) {
      throw new BridgeError('AGENT_CONTROL', 'Another agent holds the input lease.');
    }
    if (this.control.owner === 'available') this.setControl('agent', { agent, principalId, ttlMs });
    this.decision('acquire', principalId, 'accepted');
    return { session: this.id, lease: this.lease, control: { ...this.control } };
  }

  checkLease(lease, principalId, generation) {
    this.ensureRunning();
    this.expire();
    requireValue(this.control.owner === 'agent' && typeof lease === 'string' && lease === this.lease &&
      (generation === undefined || generation === this.control.generation),
    'LEASE_REVOKED', 'The agent input lease is no longer valid. Read the session state before continuing.');
    requireValue(this.control.principalId === principalId, 'AGENT_CONTROL', 'Another principal owns this lease.');
  }

  renew({ lease, generation, ttlMs }, principalId) {
    this.checkLease(lease, principalId, generation);
    this.setDeadline(ttlMs);
    this.emit('control', { ...this.control });
    this.decision('renew', principalId, 'accepted');
    return { ...this.control };
  }

  release(lease, principalId) {
    this.checkLease(lease, principalId);
    this.setControl('available');
    this.decision('release', principalId, 'accepted');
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
    this.setControl('human', { principalId, viewId });
    if (owner === 'agent') this.decision('revoke', previous, 'accepted', 'HUMAN_CONTROL');
    this.decision('takeover', principalId, 'accepted', null, viewId);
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
      this.handoff = true;
      this.setControl('available');
      this.decision('grant', principalId, 'accepted', null, viewId);
      return { ...this.control };
    });
  }

  observed(principalId, control) {
    if (control.owner === 'agent' && control.principalId === principalId &&
        control.generation === this.control.generation) this.observedGeneration = control.generation;
  }

  humanInput(data, principalId, viewId, signal, validate, privateInput = false) {
    requireValue(typeof data === 'string' && data.length > 0, 'INVALID_INPUT', 'Human input is empty.');
    try {
      requireValue(privateInput === Boolean(this.privateView), 'PRIVATE_SESSION', 'Private input state changed. Confirm the viewer state.');
      this.takeover(principalId, viewId, false);
    } catch (error) {
      this.decision('human-input', principalId, 'rejected', error.code, viewId);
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
      this.checkLease(lease, principalId, params.generation ?? generation);
      requireValue(!this.handoff || this.observedGeneration === this.control.generation,
        'SCREEN_REQUIRED', 'Read the current screen after acquiring a human handoff before sending input.');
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
    const receipt = await this.input.submit(params, principalId, null, check, encode, signal);
    if (observe === undefined) return receipt;
    // From here on the operation is read-only, even if ownership changes.
    const beforeRevision = receipt.revision;
    const result = await this.observeScreen(observe, beforeRevision, signal);
    return { ...receipt, beforeRevision, ...result };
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
      this.revision++;
      this.emit('screen');
      this.scheduleFrame();
    });
    this.pending = resized.catch(() => {});
    return resized;
  }

  screen() {
    const buffer = this.terminal.buffer.active;
    const lines = Array.from({ length: this.terminal.rows }, (_, row) =>
      buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? '');
    return {
      ...this.info(), revision: this.revision, buffer: buffer.type,
      cursor: { col: buffer.cursorX, row: buffer.cursorY }, lines,
    };
  }

  async snapshot({ since, history = 0 } = {}) {
    await this.pending;
    requireValue(!this.privateView, 'PRIVATE_SESSION', 'Private interaction cannot be captured in a snapshot.');
    requireValue(Number.isInteger(history) && history >= 0 && history <= 1000,
      'INVALID_HISTORY', 'History must be between 0 and 1000 lines.');
    const current = this.screen();
    const previous = this.snapshots.get(since);
    this.snapshots.set(current.revision, current);
    if (this.snapshots.size > SNAPSHOT_LIMIT) this.snapshots.delete(this.snapshots.keys().next().value);

    if (history > 0) {
      const buffer = this.terminal.buffer.active;
      current.history = Array.from({ length: Math.min(buffer.baseY, history) }, (_, index) =>
        buffer.getLine(Math.max(0, buffer.baseY - history) + index)?.translateToString(true) ?? '');
    }

    if (previous && history === 0 && previous.buffer === current.buffer &&
      previous.size.cols === current.size.cols && previous.size.rows === current.size.rows) {
      const { lines, ...rest } = current;
      return {
        ...rest, incremental: true, baseRevision: previous.revision,
        changes: lines.flatMap((text, row) => text === previous.lines[row] ? [] : [{ row, text }]),
      };
    }
    return { ...current, incremental: false };
  }

  async waitFor({ text, timeoutMs, afterRevision }, signal) {
    requireValue(text !== undefined, 'INVALID_WAIT', 'Expected text must be nonempty.');
    validateObservation({ text, timeoutMs });
    await this.pending;
    const { reason, snapshot } = await this.observeScreen({ text, timeoutMs }, afterRevision, signal);
    return { matched: reason === 'matched', reason: reason.replace('session-', ''), snapshot };
  }

  observeScreen({ text, timeoutMs = 10000, quietMs, exit }, afterRevision, signal) {
    requireValue(!this.privateView, 'PRIVATE_SESSION', 'Private interaction cannot be observed.');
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
        resolve({ reason, snapshot: this.screen() });
      };
      const check = () => {
        clearTimeout(quietTimer);
        const changed = afterRevision === undefined || this.revision > afterRevision;
        if (changed && text !== undefined && this.screen().lines.join('\n').includes(text)) {
          finish('matched');
        } else if (this.status === 'exited') {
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
      timer = setTimeout(() => finish('timeout'), timeoutMs);
      if (signal?.aborted) abort();
      else check();
    });
  }

  frame() {
    const buffer = this.terminal.buffer.active;
    return {
      ...this.info(), revision: this.revision,
      cursor: { col: buffer.cursorX, row: buffer.cursorY },
      modes: {
        applicationCursorKeys: this.terminal.modes.applicationCursorKeysMode,
        applicationKeypad: this.terminal.modes.applicationKeypadMode,
        bracketedPaste: this.terminal.modes.bracketedPasteMode,
      },
      rows: Array.from({ length: this.terminal.rows }, (_, row) =>
        styledLine(buffer.getLine(buffer.baseY + row), this.terminal.cols)),
    };
  }

  async currentFrame() {
    await this.pending;
    return this.frame();
  }

  scheduleFrame() {
    if (!this.listenerCount('frame') || this.frameTimer) return;
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null;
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
    clearTimeout(this.leaseTimer);
    clearTimeout(this.frameTimer);
    this.terminal.dispose();
    this.removeAllListeners();
  }
}
