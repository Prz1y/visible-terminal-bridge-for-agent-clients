import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeError, requireValue } from './errors.js';
import { styledLine } from './screen.js';
import { autoTakeover, viewerInput } from './viewer-input.js';

const TAKEOVER_HINT = 'Ctrl+] t first. Nothing sent.';
const PREFIX = '\x1d'; // Ctrl+]
const MOUSE_OFF = '\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l';
// Suppress wheel-to-arrow conversion before the host can turn it into a
// genuine-looking keystroke. Return to Windows Terminal's default on exit.
const RESET_VIEW = MOUSE_OFF + '\x1b[0m\x1b[?1l\x1b[?66l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l\x1b[?1007h';
const START_VIEW = '\x1b[?1049h\x1b[?1007l\x1b[?1004l\x1b[?2004h\x1b[?7l\x1b[2J\x1b[H';
const MOUSE = { vt200: 1000, drag: 1002, any: 1003 };

function enableVtInput(input) {
  // Newer Node releases already request VT input in raw mode. Older Windows
  // builds discard mouse records before JavaScript sees them. Set the flag
  // once, before reading. The viewer restores the TTY mode on detach.
  if (process.platform !== 'win32' || input !== process.stdin || input.rawMode === 'raw') return true;
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = fileURLToPath(new URL('./windows-input.ps1', import.meta.url));
  return spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-File', script], {
    stdio: ['inherit', 'ignore', 'ignore'], windowsHide: true, timeout: 5000,
  }).status === 0;
}

function safeText(value) {
  return String(value).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
}

function localTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = value => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function viewportSize(output) {
  return { cols: Math.max(2, Math.min(1000, output.columns)), rows: Math.max(1, Math.min(500, output.rows - 1)) };
}

export function fit(text, columns) {
  let result = '';
  let used = 0;
  for (const character of safeText(text)) {
    // History and labels lack cell metadata. Reserve two cells for non-ASCII
    // glyphs, keeping combining marks with the preceding glyph.
    const width = /\p{Mark}/u.test(character) ? 0 : character.codePointAt(0) > 0x7f ? 2 : 1;
    if (used + width > columns) break;
    result += character;
    used += width;
  }
  return { text: result, columns: used };
}

class TerminalView {
  constructor(output, session, viewId, access, invalidateInput, automatic, readOnly) {
    this.output = output;
    this.identity = `S:${session.slice(0, 8)} V:${viewId.slice(0, 8)}`;
    this.viewId = viewId;
    this.access = access;
    this.automatic = automatic;
    this.invalidateInput = () => {
      this.prefix = false;
      invalidateInput();
    };
    this.interactive = !readOnly && access.permissions.includes('human-input');
    this.rows = [];
    this.revision = -1;
    this.privacyGeneration = 0;
    this.message = '';
  }

  get needsTakeover() {
    return this.interactive && !this.automatic && this.control?.owner === 'agent';
  }

  get masked() {
    return this.control?.private && this.control.viewId !== this.viewId;
  }

  get mouseMode() {
    const modes = this.frame?.modes;
    return this.attached && !this.ended && this.interactive && !this.copy && !this.masked && modes?.sgrMouse && MOUSE[modes.mouseTracking];
  }

  get wheelHistory() {
    return this.attached && this.frame && !this.control.private && !this.frame.private &&
      this.access.permissions.includes('history') && (this.copy ? this.copy.wheel : this.frame.buffer === 'normal');
  }

  setControl(control) {
    const prior = this.control;
    if (prior && control.generation < prior.generation) return;
    if (prior && control.generation === prior.generation && control.expiresAt === prior.expiresAt &&
        control.private === prior.private && control.viewId === prior.viewId) return;
    this.control = control;
    if (prior && control.generation !== prior.generation) {
      // Do not submit a partial key sequence or paste under a new owner.
      this.invalidateInput();
    }
    this.message = '';
    if (prior?.owner === 'agent' && control.owner === 'available' &&
        prior.expiresAt && Date.parse(prior.expiresAt) <= Date.now()) this.message = 'Agent lease expired';
    if (prior && (control.private !== prior.private || control.private && control.viewId !== prior.viewId)) {
      this.privacyGeneration = control.generation;
      // Invalidate the frozen screen and any pending history result before
      // drawing a disclosure boundary. Only a new broker frame may restore it.
      this.copy = null;
      this.invalidateInput();
      this.frame = null;
      this.rows = [];
      this.output.write('\x1b[?25l\x1b[0m\x1b[2J\x1b[H');
    }
    // Titles are metadata. Do not include command text, names or error text.
    const owner = control.private ? 'Private' : control.owner;
    this.output.write(`\x1b]0;VTB ${this.identity} | ${this.interactive ? owner : 'Read only'}\x07`);
  }

  show(message) {
    this.message = message;
    this.draw();
  }

  status() {
    if (this.output.rows < 2) return '';
    const { owner, agent, viewId, disconnected } = this.control;
    const mine = this.attached && owner === 'human' && viewId === this.viewId && !disconnected;
    const hidden = this.masked;
    const restricted = this.control.private || this.frame?.private;
    const width = this.output.columns;
    const bar = '\x1b[0;38;2;201;213;225;48;2;26;35;49m';
    const key = '\x1b[1;97m';
    const color = this.ended ? '232;154;144' : restricted ? '222;177;255' :
      owner === 'agent' ? '130;198;255' : owner === 'human' ? '115;227;178' : '250;211;127';
    const badge = '\x1b[0;1;38;2;12;23;36;48;2;' + color + 'm';

    // The title carries both IDs. Reserve room for the next valid shortcut.
    const mode = this.interactive ? '' : width < 36 ? 'RO ' : 'READ ONLY  ';
    const state = owner === 'agent' ? 'AGENT' : owner === 'available' ? 'AVAILABLE' :
      mine ? 'YOU' : disconnected ? 'HUMAN OFFLINE' : 'HUMAN';
    let label = mode + (restricted ? 'PRIVATE ' : '') + state;
    if (hidden) label = mode + 'PRIVATE';
    if (this.ended) label = (restricted ? 'PRIVATE ' : '') + this.ended;
    if (!hidden && !this.ended && owner === 'agent') {
      const name = safeText(agent).trim();
      const room = width - label.length - 3;
      const keyWidth = '  Ctrl+] t'.length;
      const limit = Math.min(32, room >= 12 + keyWidth ? room - keyWidth : room);
      if (name && limit >= 3) {
        const clipped = fit(name, limit).text;
        label += ' ' + (clipped === name ? name : fit(name, limit - 1).text + '~');
      }
    }
    const header = fit(' ' + label + ' ', width);
    let remaining = width - header.columns;
    let line = '\x1b[' + this.output.rows + ';1H' + bar + '\x1b[2K' + badge + header.text + bar;
    const hint = (shortcut, description) => {
      const prefix = '  ' + shortcut;
      if (prefix.length > remaining) return false;
      const full = prefix.length + 1 + description.length <= remaining;
      line += key + prefix + bar + (full ? ' ' + description : '');
      remaining -= prefix.length + (full ? 1 + description.length : 0);
      return full;
    };
    const message = text => { line += fit('  ' + text, remaining).text; };

    if (this.message) message(this.message);
    else if (!this.attached) message('Opening...');
    else if (this.copy && !this.prefix) {
      hint('Esc', this.ended ? 'Final' : 'Live');
      const { wheel, offset } = this.copy;
      message(wheel ? 'History | ' + offset + ' lines back | Ctrl+] c Copy' :
        'Copy | ' + offset + ' lines back | PgUp/PgDn');
    } else if (this.ended) {
      const history = !restricted && this.frame?.buffer === 'normal' && this.access.permissions.includes('history');
      if (this.prefix) {
        const menu = [['d', 'Close']];
        if (!restricted && (!this.copy || this.copy.wheel)) menu.push(['c', 'Copy']);
        if (history) menu.push(['u', 'History']);
        if (this.copy) menu.push(['l', 'Final']);
        for (const item of menu) if (!hint(...item)) break;
      } else {
        if (!restricted && !hidden) {
          hint('Ctrl+] c', 'Copy');
          if (history) hint('PgUp/PgDn', 'Scroll');
        }
        if (!hint('Enter/q', 'Close')) hint('q', 'Close');
      }
    } else {
      const history = !restricted && this.access.permissions.includes('history');
      const primary = hidden || (!this.interactive && !history && !this.copy) ? ['d', 'Detach'] : this.copy ? ['l', 'Live'] :
        !this.interactive ? ['u', 'History'] : this.control.private ? ['P', 'End private'] :
        mine ? ['g', 'Hand off'] : ['t', this.needsTakeover ? 'Take over first' : 'Take over'];
      if (this.prefix) {
        const menu = [primary];
        if (primary[0] !== 'd') {
          menu.push(['d', 'Detach']);
          if (!restricted && (!this.copy || this.copy.wheel)) menu.push(['c', 'Copy']);
          if (history && (this.interactive || this.copy)) menu.push(['u', 'History']);
          if (!restricted && !this.needsTakeover && this.interactive && this.access.permissions.includes('private-input')) menu.push(['p', 'Private']);
          if (this.interactive && !this.needsTakeover && !this.copy) menu.push(['Ctrl+]', 'Literal']);
        }
        for (const item of menu) if (!hint(...item)) break;
      } else if (!restricted && ('  Ctrl+] c Copy  ' + primary.join(' ')).length <= remaining) {
        hint('Ctrl+] c', 'Copy');
        hint(...primary);
      } else hint('Ctrl+] ' + primary[0], primary[1]);
    }
    return line + '\x1b[0m';
  }

  draw() {
    const viewport = viewportSize(this.output);
    const frame = this.frame;
    const copy = this.copy;
    const grid = copy?.grid || frame?.grid;
    const history = copy?.history ?? [];
    const start = Math.max(0, history.length - (copy?.offset ?? 0));
    const count = Math.min(viewport.rows, history.length + (grid?.length ?? 0) - start);
    let output = '\x1b[?25l';
    if (this.cols !== viewport.cols || this.height !== viewport.rows) {
      this.cols = viewport.cols;
      this.height = viewport.rows;
      this.rows = [];
      output += '\x1b[0m\x1b[2J\x1b[H';
    }
    for (let row = 0; row < Math.max(count, this.rows.length); row++) {
      const index = start + row;
      const line = row >= count ? '' : index < history.length ?
        fit(history[index], viewport.cols).text : styledLine(grid[index - history.length], viewport.cols);
      if (line !== this.rows[row]) {
        output += `\x1b[${row + 1};1H\x1b[0m\x1b[2K${line}`;
        this.rows[row] = line;
      }
    }
    this.rows.length = count;
    const modes = frame && !copy && this.interactive ? frame.modes : {};
    // Request SGR reports from the host without enabling mouse input in the PTY.
    const mouse = this.vtInput && (this.mouseMode || (this.wheelHistory && MOUSE.vt200));
    const inputModes = `\x1b[?1${modes.applicationCursorKeys ? 'h' : 'l'}\x1b[?66${modes.applicationKeypad ? 'h' : 'l'}` +
      MOUSE_OFF + (mouse ? `\x1b[?1006h\x1b[?${mouse}h` : '');
    if (this.inputModes !== inputModes) {
      this.inputModes = inputModes;
      output += inputModes;
    }
    output += this.status();
    const cursor = frame?.cursor;
    if (!this.ended && cursor && cursor.visible && !copy && cursor.row < viewport.rows && cursor.col < viewport.cols) {
      output += `\x1b[${cursor.row + 1};${cursor.col + 1}H\x1b[?25h`;
    }
    this.output.write(output);
  }

  render(frame) {
    // A control-only change can arrive with the attach reply. Keep its screen
    // without rolling the badge back or painting across a privacy boundary.
    if (frame.revision < this.revision || frame.control.generation < this.privacyGeneration) return;
    if (!this.control || frame.control.generation > this.control.generation) this.setControl(frame.control);
    if (this.masked) return;
    this.frame = frame;
    this.revision = frame.revision;
    if (!this.copy) this.draw();
  }

  async scroll(client, session, direction, wheel = false) {
    if (direction === 'l') {
      this.copy = null;
      this.show('');
      return;
    }
    if (!this.frame || this.control.private || this.frame.private) return this.show('History unavailable');
    if (wheel && !this.copy && direction === 'j') return;
    const copy = this.copy ??= { grid: this.frame.grid, offset: 0, wheel };
    if (direction === 'c') {
      copy.wheel = false;
      return this.show('');
    }
    if (!this.access.permissions.includes('history') || this.frame.buffer !== 'normal') {
      return this.show(this.ended ? 'History unavailable | Esc Final' : 'History unavailable | Esc Live');
    }
    // Coalesce rapid turns while the one frozen history snapshot is in flight.
    const step = wheel ? 3 : this.height;
    copy.offset = Math.max(0, Math.min(copy.history?.length ?? 1000, copy.offset + (direction === 'u' ? step : -step)));
    if (!copy.history) {
      if (copy.request) return;
      this.show('');
      let snapshot;
      try {
        copy.request = client.request('snapshot', { session, history: 1000, structured: true });
        snapshot = await copy.request;
      } catch (error) {
        if (this.copy !== copy) return;
        this.copy = null;
        throw error;
      }
      if (this.copy !== copy) return;
      if (snapshot.private) {
        this.copy = null;
        return this.show('History unavailable');
      }
      copy.history = snapshot.history ?? [];
      copy.grid = snapshot.grid;
      copy.offset = Math.min(copy.offset, copy.history.length);
    }
    if (copy.wheel && !copy.offset) this.copy = null;
    this.show('');
  }
}

export async function attachTerminal(client, session, viewId, { input = process.stdin, output = process.stdout } = {}) {
  requireValue(input.isTTY && output.isTTY && typeof input.setRawMode === 'function',
    'TERMINAL_REQUIRED', 'Run attach in a real interactive terminal.');

  const { access } = client.hello;
  const queued = [];
  let view;
  let finished = false;
  let switchingPrivate = false;
  let privateRequested = false;
  let finish;
  let failure;
  const done = new Promise(resolve => { finish = message => {
    if (finished) return;
    finished = true;
    resolve(message);
  }; });

  function endView(info, lost) {
    // Invalidate any half-entered shortcut or paste and pending history.
    // The final grid is still rendered, but this view can no longer write.
    view.copy = null;
    view.invalidateInput();
    view.interactive = false;
    const stamp = localTime(lost ? info?.lostAt : info?.exitedAt);
    const suffix = stamp ? ' ' + stamp : '';
    view.ended = lost ? 'PTY lost. Outcome unknown.' + suffix :
      `Exited (${info?.exit?.exitCode ?? 'unknown'})` + suffix;
    output.write(`\x1b]0;VTB ${view.identity} | ${view.control.private || view.frame?.private ? 'Private | ' : ''}Read only\x07`);
    view.show('');
  }

  function handleEvent(message) {
    if (finished || message.sessionId !== session || viewId !== undefined && message.viewId !== viewId) return;
    if (!view) {
      queued.push(message);
      return;
    }
    if (message.event === 'detach') {
      finish(message.reason === 'HELD_VIEW_LIMIT' ? 'Held view limit reached. Detached by the bridge.' :
        view.ended || 'Detached by the bridge.');
    } else if (message.event === 'frame') {
      view.render(message.frame);
      if (!view.ended && ['exited', 'lost'].includes(message.frame.status)) {
        endView(message.frame, message.frame.status === 'lost');
      }
    }
    else if (message.event === 'control') {
      view.setControl(message.control);
      view.draw();
    } else if (message.event === 'lost' || message.event === 'exit') {
      endView(message.info, message.event === 'lost');
    }
  }

  function reportError(error) {
    if (finished) return;
    if (error.code === 'DISCONNECTED') return handleClose();
    if (['SESSION_EXITED', 'SESSION_LOST'].includes(error.code)) {
      view.ended = error.code;
      view.interactive = false;
      view.invalidateInput();
    }
    const message = {
      TAKEOVER_REQUIRED: TAKEOVER_HINT,
      PRIVATE_SESSION: 'Private session. Observation suspended.',
      PRIVATE_RESIDUE: 'Still private. Clear the program screen before disclosing.',
      HUMAN_CONTROL: 'Another person has control. Ctrl+] t to take over.',
      LEASE_REVOKED: 'Lease revoked. Check control.',
      STATE_UNKNOWN: 'Outcome unknown. Check before retrying.',
      REQUEST_TIMEOUT: 'Timed out. Check before retrying.',
    }[error.code];
    view.show(message || (error instanceof BridgeError ? error.code : 'Viewer request failed'));
  }

  function request(method, params = {}) {
    if (finished || view.ended || !view.attached || !view.interactive || view.masked || switchingPrivate) return;
    switchingPrivate = method === 'human-private';
    client.request(method, { ...params, viewId }).then(result => {
      if (finished || method === 'resize') return;
      const control = result.control ?? result;
      if (control.generation < view.control.generation) return;
      view.setControl(control);
      if (method === 'human-grant' || method === 'human-takeover') view.show('');
      else if (method === 'human-private') {
        const confirmed = view.control.private === params.active && (!params.active || view.control.viewId === viewId);
        if (confirmed) privateRequested = false;
        view.show(confirmed ? '' : 'Private mode not confirmed');
      }
    }).catch(reportError).finally(() => {
      if (method === 'human-private') switchingPrivate = false;
    });
  }

  function send(text) {
    if (!text || finished || view.ended) return;
    if (!view.attached || view.copy) return;
    if (!view.interactive) return view.show('Read only. Nothing sent.');
    if (view.needsTakeover) return view.show(TAKEOVER_HINT);
    if (switchingPrivate) return view.show('Wait for private mode confirmation. Nothing sent.');
    if (privateRequested) return view.show('Private input unconfirmed. Ctrl+] p retry, P cancel.');
    request('human-input', { text, ...(view.control.private ? { private: true } : {}) });
  }

  function keys(chunk) {
    if (finished) return;
    if (view.copy && !view.prefix && !chunk.includes(PREFIX)) {
      const direction = { '\x1b[5~': 'u', '\x1b[6~': 'j', '\x1b': 'l' }[chunk];
      if (direction) view.scroll(client, session, direction).catch(reportError);
      return;
    }
    if (view.ended && !view.prefix && chunk.startsWith('\x1b')) {
      if (chunk === '\x1b[5~' && view.attached) view.scroll(client, session, 'u').catch(reportError);
      return;
    }
    let text = '';
    for (const character of chunk) {
      if (!view.prefix) {
        if (character === PREFIX) {
          send(text);
          text = '';
          view.prefix = true;
          view.show('');
        } else if (view.ended) {
          if (!view.copy && (character === '\r' || character === '\n' || character === 'q' || character === 'Q')) return finish(view.ended);
        } else text += character;
        continue;
      }
      view.prefix = false;
      view.show('');
      if (character === 'd') return finish(view.ended || 'Detached. The shared session remains available.');
      if (!view.attached) return;
      if ('cujl'.includes(character)) view.scroll(client, session, character).catch(reportError);
      else if (view.ended) continue;
      else if (view.needsTakeover && character !== 't') return view.show(TAKEOVER_HINT);
      else if (character === 'g' && view.control.private) view.show('End private mode before handoff.');
      else if (character === 'g') request('human-grant');
      else if (character === 't') request('human-takeover');
      else if (character === 'p' || character === 'P') {
        if (switchingPrivate || !view.interactive || view.masked) return;
        if (character === 'P' && privateRequested && !view.control.private) {
          privateRequested = false;
          return view.show('Private request cancelled. Normal input active.');
        }
        privateRequested = character === 'p';
        if (access.permissions.includes('private-input')) request('human-private', { active: character === 'p' });
        else view.show('Private input permission required');
        // Do not submit text typed in the same chunk as a privacy transition,
        // including when the operator lacks permission or the request fails.
        return;
      } else if (character === PREFIX) text += PREFIX;
      else text += PREFIX + character;
    }
    send(text);
  }

  const parser = viewerInput({
    keys,
    paste(text) {
      send(view.frame?.modes.bracketedPaste ? `\x1b[200~${text}\x1b[201~` : text);
    },
    mouse(sequence, button, col, row) {
      const size = viewportSize(output);
      if ((button & ~0x1f) === 0x40) {
        // Ignore horizontal motion, release reports and the status row.
        if (!finished && view.wheelHistory && !(button & 2) && sequence.endsWith('M') &&
            col > 0 && col <= size.cols && row > 0 && row <= size.rows) {
          view.scroll(client, session, button & 1 ? 'j' : 'u', true).catch(reportError);
        }
        return;
      }
      if (!view.mouseMode || (button & 32) && (button & 3) === 3) return;
      if (col > 0 && col <= Math.min(size.cols, view.frame.size.cols) &&
          row > 0 && row <= Math.min(size.rows, view.frame.size.rows)) send(sequence);
    },
    warning: message => view.show(message),
  });
  const handleResize = () => {
    if (finished) return;
    view.draw();
    if (!view.ended && access.permissions.includes('resize')) request('resize', viewportSize(output));
  };
  const handleSignal = () => finish('Detached. The shared session remains available.');
  const handleClose = () => finish(`Disconnected. Outcome unknown. Reattach to ${session} if still running.`);
  const originalRawMode = input.isRaw;

  client.on('event', handleEvent);
  client.once('closed', handleClose);
  input.once('end', handleSignal);
  input.once('close', handleSignal);
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
  const interrupted = done.then(() => null);
  try {
    const guard = viewId === undefined && access.permissions.includes('human-input') && !autoTakeover();
    const initialSize = viewportSize(output);
    const attachment = await Promise.race([client.request('attach',
      { session, viewId, viewerPid: process.pid, ...initialSize, ...(guard && { autoTakeover: false }) }), interrupted]);
    if (finished) {
      failure = await done;
      return;
    }
    const { frame, viewId: registered, autoTakeover: automatic = true, readOnly = false } = attachment;
    requireValue(!guard || !automatic || readOnly, 'TAKEOVER_UNCONFIRMED', 'The broker did not confirm explicit takeover.');
    viewId = registered;
    view = new TerminalView(output, session, viewId, access, parser.invalidate, automatic, readOnly);
    input.setRawMode(true);
    view.vtInput = enableVtInput(input);
    input.setEncoding('utf8');
    output.write(START_VIEW);
    view.setControl(frame.control);
    // A privacy notification may have overtaken the initial frame.
    // Establish the newest known control before painting buffered screens.
    for (const message of queued) {
      if (message.viewId !== viewId) continue;
      if (message.event === 'control') view.setControl(message.control);
      else if (message.event === 'frame') view.setControl(message.frame.control);
    }
    for (const message of queued) handleEvent(message);
    queued.length = 0;
    if (!finished) {
      view.render(frame);
      if (!view.ended && (frame.status === 'lost' || frame.status === 'exited')) {
        handleEvent({ event: frame.status === 'lost' ? 'lost' : 'exit', info: frame, sessionId: session, viewId });
      }
    }
    if (finished) {
      failure = await done;
      return;
    }

    input.on('data', parser.write);
    input.resume();
    output.on('resize', handleResize);
    const ready = await Promise.race([client.request('view-ready', { viewId }), interrupted]);
    if (ready && ready.state !== 'attached') finish(`Viewer ${ready.state}: ${ready.reason}`);
    else if (!finished) {
      view.invalidateInput();
      view.attached = true;
      if (!view.vtInput && access.permissions.includes('history')) view.message = 'Wheel unavailable. Ctrl+] c then PgUp/PgDn';
      view.draw();
      // The terminal may resize while the broker is preparing the first
      // frame or acknowledging rendering. Apply the current size on ready.
      const size = viewportSize(output);
      if (access.permissions.includes('resize') && (size.cols !== initialSize.cols || size.rows !== initialSize.rows)) {
        request('resize', size);
      }
    }
    failure = await done;
  } catch (error) {
    if (finished) {
      failure = await done;
      return;
    }
    failure = error instanceof BridgeError ? error.code : 'The visible viewer failed.';
    throw error;
  } finally {
    finished = true;
    parser.dispose();
    input.off('data', parser.write);
    input.off('end', handleSignal);
    input.off('close', handleSignal);
    if (view) {
      view.copy = null;
      input.pause();
      input.setRawMode(originalRawMode);
      output.write(RESET_VIEW);
    }
    output.off('resize', handleResize);
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
    client.off('event', handleEvent);
    client.off('closed', handleClose);
    if (failure && view) output.write(`${safeText(failure)}\n`);
  }
}
