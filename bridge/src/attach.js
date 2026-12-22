import { BridgeError, requireValue } from './errors.js';

const PREFIX = '\x1d'; // Ctrl+]
const RESET_VIEW = '\x1b[0m\x1b[?1l\x1b[?66l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l';
const START_VIEW = '\x1b[?1049h\x1b[?1004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?7l\x1b[2J\x1b[H';

function safeTitle(value) {
  return Array.from(String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, '')).slice(0, 80).join('');
}

function viewportSize(output) {
  return { cols: output.columns, rows: Math.max(1, output.rows - 1) };
}

function fitStatus(text, columns) {
  let result = '';
  let used = 0;
  for (const character of text) {
    // Reserve two cells for non-ASCII characters so status text cannot wrap
    // into the shell viewport, even with wide session or agent names.
    const width = character.codePointAt(0) > 0x7f ? 2 : 1;
    if (used + width > columns) break;
    result += character;
    used += width;
  }
  return { text: result, columns: used };
}

class TerminalView {
  constructor(output, interactive) {
    this.interactive = interactive;
    this.output = output;
    this.rows = [];
    this.revision = -1;
    this.size = null;
    this.modes = null;
    this.session = '';
    this.controlGeneration = -1;
    this.currentControl = null;
    this.prefix = false;
    this.message = '';
    this.frame = null;
    this.viewport = null;
  }

  title(message) {
    this.output.write(`\x1b]0;Visible Terminal Bridge | ${safeTitle(this.session)} | ${safeTitle(message)}\x07`);
  }

  control(control) {
    if (control.generation <= this.controlGeneration) return;
    this.controlGeneration = control.generation;
    this.currentControl = control;
    this.message = '';
    this.title(control.owner === 'agent' ? `Agent: ${control.agent}` :
      control.owner === 'human' ? 'Human control | Ctrl+] g to grant' : 'Available for an agent');
    this.redrawStatus();
  }

  showMessage(message) {
    this.message = message;
    this.title(message);
    this.redrawStatus();
  }

  setPrefix(active) {
    this.prefix = active;
    this.redrawStatus();
  }

  statusSequence() {
    if (this.output.rows < 2 || !this.currentControl) return '';
    const { owner, agent } = this.currentControl;
    const label = this.frame?.status === 'lost' ? 'Lost' : this.frame?.status === 'exited' ? 'Exited' :
      owner === 'agent' ? `Agent (${safeTitle(agent)})` : owner === 'human' ? 'Human' : 'Available';
    const ownerStyle = owner === 'agent' ? '\x1b[1;97;44m' :
      owner === 'human' ? '\x1b[1;30;42m' : '\x1b[1;30;43m';
    const barStyle = '\x1b[0;97;100m';
    const ownerPart = fitStatus(` Control: ${label} `, this.output.columns);
    const detail = !this.interactive ? ' | Read only | Ctrl+] d Detach' : this.prefix ? ' | Prefix: g Grant | t Take | d Detach | Ctrl+] Literal' :
      ` | ${safeTitle(this.session)} | ${this.message ? safeTitle(this.message) : 'Ctrl+] g Grant | Ctrl+] t Take | Ctrl+] d Detach'}`;
    const detailPart = fitStatus(detail, this.output.columns - ownerPart.columns);
    return `\x1b[${this.output.rows};1H${barStyle}\x1b[2K${ownerStyle}${ownerPart.text}${barStyle}${detailPart.text}\x1b[K\x1b[0m`;
  }

  cursorSequence() {
    const size = viewportSize(this.output);
    const cursor = this.frame.cursor;
    const row = Math.min(cursor.row + 1, size.rows);
    const col = Math.min(cursor.col + 1, size.cols);
    return `\x1b[0m\x1b[${row};${col}H\x1b[?25h`;
  }

  redrawStatus() {
    if (!this.frame) return;
    const bar = this.statusSequence();
    if (bar) this.output.write(`\x1b[?25l${bar}${this.cursorSequence()}`);
  }

  resize() {
    if (this.frame) this.render(this.frame);
  }

  render(frame) {
    if (frame.revision < this.revision) return;
    this.session = frame.name;
    this.frame = frame;
    this.control(frame.control);
    const { cols, rows } = frame.size;
    const viewport = viewportSize(this.output);
    let output = '\x1b[?25l';
    if (!this.size || this.size.cols !== cols || this.size.rows !== rows ||
      !this.viewport || this.viewport.cols !== viewport.cols || this.viewport.rows !== viewport.rows) {
      this.rows = [];
      this.size = frame.size;
      this.viewport = viewport;
      output += '\x1b[0m\x1b[2J\x1b[H';
    }
    for (let row = 0; row < frame.rows.length; row++) {
      if (frame.rows[row] !== this.rows[row] && row < viewport.rows) {
        output += `\x1b[${row + 1};1H\x1b[0m\x1b[2K${frame.rows[row]}`;
      }
    }
    // Only input-related modes are mirrored to the outer terminal. Display
    // modes and buffer operations belong to the headless terminal renderer.
    if (JSON.stringify(frame.modes) !== JSON.stringify(this.modes)) {
      const modes = frame.modes;
      output += `\x1b[?1${modes.applicationCursorKeys ? 'h' : 'l'}`;
      output += `\x1b[?66${modes.applicationKeypad ? 'h' : 'l'}`;
      output += `\x1b[?2004${modes.bracketedPaste ? 'h' : 'l'}`;
      this.modes = modes;
    }
    output += this.statusSequence() + this.cursorSequence();
    this.output.write(output);
    this.rows = frame.rows;
    this.revision = frame.revision;
  }
}

export async function attachTerminal(client, session, viewId) {
  const input = process.stdin;
  const output = process.stdout;
  requireValue(input.isTTY && output.isTTY && typeof input.setRawMode === 'function',
    'TERMINAL_REQUIRED', 'Run attach in a real interactive terminal.');

  const { permissions } = client.hello.access;
  const interactive = permissions.includes('human-input');
  const view = new TerminalView(output, interactive);
  const queued = [];
  let ready = false;
  let finished = false;
  let exited = false;
  let prefix = false;
  let pendingEscape = '';
  let escapeTimer;
  let finish;
  let failure;
  const done = new Promise(resolve => { finish = message => {
    if (finished) return;
    finished = true;
    resolve(message);
  }; });

  function handleEvent(message) {
    if (finished) return;
    if (!ready) {
      queued.push(message);
      return;
    }
    if (message.event === 'detach') finish('Detached by the bridge.');
    else if (message.event === 'frame') view.render(message.frame);
    else if (message.event === 'control') view.control(message.control);
    else if (message.event === 'lost') {
      exited = true;
      view.showMessage('PTY lost. Process outcome unknown. Press any key to detach.');
    } else if (message.event === 'exit') {
      exited = true;
      view.showMessage(`Session exited (${message.info.exit?.exitCode ?? 'unknown'}). Press any key to detach.`);
    }
  }

  function reportError(error) {
    if (finished) return;
    if (error.code === 'DISCONNECTED') finish('Bridge connection closed.');
    else if (error.code === 'SESSION_EXITED') {
      exited = true;
      view.showMessage('Session exited. Press any key to detach.');
    } else view.showMessage(error.message);
  }

  function request(method, params = {}) {
    if (!interactive && method.startsWith('human-')) return;
    client.request(method, { ...params, viewId }).catch(reportError);
  }

  function handleInput(chunk) {
    if (exited) { finish('Detached.'); return; }
    let text = '';
    const flush = () => {
      if (text) request('human-input', { text });
      text = '';
    };
    for (const character of chunk) {
      if (!prefix) {
        if (character === PREFIX) {
          flush();
          prefix = true;
          view.setPrefix(true);
        } else text += character;
        continue;
      }
      prefix = false;
      view.setPrefix(false);
      if (character === 'd') {
        flush();
        finish('Detached. The shared session remains available.');
        return;
      }
      if (character === 'g') request('human-grant');
      else if (character === 't') request('human-takeover');
      else if (character === PREFIX) text += PREFIX;
      else text += PREFIX + character;
    }
    flush();
  }

  function handleTerminalInput(chunk) {
    clearTimeout(escapeTimer);
    // Focus reports can already be queued by the outer terminal when attach
    // disables focus tracking. They are terminal events, not human keystrokes.
    let text = (pendingEscape + chunk).replace(/\x1b\[[IO]/g, '');
    pendingEscape = '';
    if (text.endsWith('\x1b[')) {
      pendingEscape = '\x1b[';
      text = text.slice(0, -2);
    } else if (text.endsWith('\x1b')) {
      pendingEscape = '\x1b';
      text = text.slice(0, -1);
    }
    if (text) handleInput(text);
    if (pendingEscape) {
      escapeTimer = setTimeout(() => {
        const remaining = pendingEscape;
        pendingEscape = '';
        if (!finished) handleInput(remaining);
      }, 20);
    }
  }

  const handleResize = () => {
    view.resize();
    if (permissions.includes('resize')) request('resize', viewportSize(output));
  };
  const handleSignal = () => finish('Detached. The shared session remains available.');
  const handleClose = () => finish('Bridge connection closed.');
  const originalRawMode = input.isRaw;

  client.on('event', handleEvent);
  client.once('closed', handleClose);
  try {
    const { frame, viewId: registered } = await client.request('attach',
      { session, viewId, viewerPid: process.pid, ...viewportSize(output) });
    viewId = registered;
    if (finished) return;
    input.setRawMode(true);
    input.setEncoding('utf8');
    output.write(START_VIEW);
    ready = true;
    view.render(frame);
    if (frame.status === 'lost') handleEvent({ event: 'lost', info: frame });
    if (frame.status === 'exited') handleEvent({ event: 'exit', info: frame });
    for (const message of queued) handleEvent(message);
    queued.length = 0;

    input.on('data', handleTerminalInput);
    input.resume();
    output.on('resize', handleResize);
    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);
    if (registered && !finished) request('view-ready');
    failure = await done;
  } catch (error) {
    failure = error instanceof BridgeError ? error.message : 'The visible viewer failed.';
    throw error;
  } finally {
    finished = true;
    clearTimeout(escapeTimer);
    input.off('data', handleTerminalInput);
    input.pause();
    if (ready) {
      input.setRawMode(originalRawMode);
      output.write(RESET_VIEW);
    }
    output.off('resize', handleResize);
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
    client.off('event', handleEvent);
    client.off('closed', handleClose);
    if (failure && ready) output.write(`${failure}\n`);
  }
}
