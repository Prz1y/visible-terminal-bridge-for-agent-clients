import { BridgeError, requireValue } from './errors.js';

const PREFIX = '\x1d'; // Ctrl+]
const RESET_VIEW = '\x1b[0m\x1b[?1l\x1b[?66l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l';
const START_VIEW = '\x1b[?1049h\x1b[?1004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?7l\x1b[2J\x1b[H';

function safeTitle(value) {
  return String(value).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80);
}

class TerminalView {
  constructor(output) {
    this.output = output;
    this.rows = [];
    this.revision = -1;
    this.size = null;
    this.modes = null;
    this.session = '';
    this.controlGeneration = -1;
  }

  title(message) {
    this.output.write(`\x1b]0;Visible Terminal Bridge | ${safeTitle(this.session)} | ${safeTitle(message)}\x07`);
  }

  control(control) {
    if (control.generation <= this.controlGeneration) return;
    this.controlGeneration = control.generation;
    this.title(control.owner === 'agent' ? `Agent: ${control.agent}` :
      control.owner === 'human' ? 'Human control | Ctrl+] g to grant' : 'Available for an agent');
  }

  render(frame) {
    if (frame.revision < this.revision) return;
    this.session = frame.name;
    this.control(frame.control);
    const { cols, rows } = frame.size;
    let output = '\x1b[?25l';
    if (!this.size || this.size.cols !== cols || this.size.rows !== rows) {
      this.rows = [];
      this.size = frame.size;
      output += '\x1b[0m\x1b[2J\x1b[H';
    }
    for (let row = 0; row < frame.rows.length; row++) {
      if (frame.rows[row] !== this.rows[row] && row < this.output.rows) {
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
    const cursorRow = Math.min(frame.cursor.row + 1, this.output.rows || rows);
    const cursorCol = Math.min(frame.cursor.col + 1, this.output.columns || cols);
    output += `\x1b[0m\x1b[${cursorRow};${cursorCol}H\x1b[?25h`;
    this.output.write(output);
    this.rows = frame.rows;
    this.revision = frame.revision;
  }
}

export async function attachTerminal(client, session) {
  const input = process.stdin;
  const output = process.stdout;
  requireValue(input.isTTY && output.isTTY && typeof input.setRawMode === 'function',
    'TERMINAL_REQUIRED', 'Run attach in a real interactive terminal.');

  const view = new TerminalView(output);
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
    if (message.event === 'frame') view.render(message.frame);
    else if (message.event === 'control') view.control(message.control);
    else if (message.event === 'exit') {
      exited = true;
      view.title(`Session exited (${message.info.exit?.exitCode ?? 'unknown'}). Press any key to detach.`);
    }
  }

  function reportError(error) {
    if (finished) return;
    if (error.code === 'DISCONNECTED') finish('Bridge connection closed.');
    else if (error.code === 'SESSION_EXITED') {
      exited = true;
      view.title('Session exited. Press any key to detach.');
    } else view.title(error.message);
  }

  function request(method, params = {}) {
    client.request(method, params).catch(reportError);
  }

  function handleInput(chunk) {
    if (exited) { finish('Session exited.'); return; }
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
        } else text += character;
        continue;
      }
      prefix = false;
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

  const handleResize = () => request('resize', { cols: output.columns, rows: output.rows });
  const handleSignal = () => finish('Detached. The shared session remains available.');
  const handleClose = () => finish('Bridge connection closed.');
  const originalRawMode = input.isRaw;

  client.on('event', handleEvent);
  client.once('closed', handleClose);
  try {
    const { frame } = await client.request('attach', { session, cols: output.columns, rows: output.rows });
    if (finished) return;
    input.setRawMode(true);
    input.setEncoding('utf8');
    output.write(START_VIEW);
    ready = true;
    view.render(frame);
    if (frame.status === 'exited') handleEvent({ event: 'exit', info: frame });
    for (const message of queued) handleEvent(message);
    queued.length = 0;

    input.on('data', handleTerminalInput);
    input.resume();
    output.on('resize', handleResize);
    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);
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
