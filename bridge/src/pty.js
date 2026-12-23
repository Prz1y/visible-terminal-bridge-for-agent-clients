import { fork } from 'node:child_process';
import { statSync } from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { ensureDarwinHelper } from './darwin-pty.js';
import { BridgeError, requireValue } from './errors.js';
import { userEnvironment } from './secrets.js';

const windows = process.platform === 'win32';
// Earlier builds silently select winpty and its PID-based kill fallback.
export const ptyBackend = windows ? (Number(os.release().split('.')[2]) >= 18309 ? 'conpty' : null) : 'unix';

const failures = {
  write: ['PTY_WRITE_FAILED', 'Could not submit terminal input. Check the session before retrying.'],
  resize: ['PTY_RESIZE_FAILED', 'Could not resize the terminal.'],
  close: ['PTY_CLOSE_FAILED', 'Could not request terminal closure. Check the session.'],
};

export function startPty({ program, args, cwd, env, cols, rows, recovery }, onData, onEnd) {
  requireValue(ptyBackend, 'CAPABILITY_UNAVAILABLE', 'A handle-based ConPTY backend is required.');
  requireValue(![program, cwd, ...args].some(value => value.includes('\0')),
    'INVALID_PROGRAM', 'Program, arguments and working directory must be free of NUL characters.');
  requireValue(statSync(cwd).isDirectory(), 'SPAWN_FAILED', 'Invalid terminal working directory.');
  const options = { name: 'xterm-256color', cols, rows, cwd, env };
  let failed = false;
  let stream, submit, started;
  if (windows) {
    const child = fork(new URL('./conpty.js', import.meta.url), [], {
      // libuv normally binds a Windows child to the parent's lifetime.
      // Keep IPC and the process handle. No breakaway from an enclosing job.
      detached: Boolean(recovery),
      stdio: ['ignore', 'pipe', 'ignore', 'ipc'], windowsHide: true, execArgv: [], env: userEnvironment(),
    });
    stream = child.stdout.setEncoding('utf8');
    let exit = null;
    let startup = 'pending';
    let controlFailed = false;
    let nextId = 0;
    const pending = new Map();
    let resolveStart, rejectStart;
    started = new Promise((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    function failStartup(knownFailure) {
      if (startup !== 'pending') return;
      startup = 'failed';
      rejectStart(knownFailure ?
        new BridgeError('SPAWN_FAILED', 'Could not start the requested terminal program.') :
        new BridgeError('STATE_UNKNOWN', 'Terminal startup could not be confirmed. Inspect the bridge before retrying.'));
    }
    function loseControl() {
      controlFailed = true;
      for (const done of pending.values()) done(false);
      pending.clear();
      failStartup(!child.pid);
    }
    function breakControl() {
      loseControl();
      if (child.connected) child.disconnect();
    }
    function send(message) {
      if (!child.connected) return loseControl();
      try {
        child.send(message, error => { if (error) breakControl(); });
      } catch {
        breakControl();
      }
    }
    const exited = new Promise(resolve => {
      child.once('exit', resolve);
      child.on('error', () => {
        if (!child.pid) {
          failStartup(true);
          resolve();
        }
        breakControl();
      });
    });
    child.on('message', message => {
      if (Number.isSafeInteger(message.pid) && message.pid > 0) {
        if (startup === 'pending') {
          startup = 'started';
          resolveStart(message.pid);
        }
      } else if (message.spawnFailed === true) failStartup(true);
      else if (message.fault) failed = true;
      else if ('ok' in message) {
        const done = pending.get(message.id);
        pending.delete(message.id);
        done?.(message.ok === true);
      } else if (Number.isInteger(message.exitCode)) exit = message;
    });
    const disconnected = new Promise(resolve => child.once('disconnect', () => {
      loseControl();
      resolve();
    }));
    const drained = new Promise(resolve => stream.once('close', resolve));
    // Process exit can precede IPC and final output. Conversely, an
    // explicit disconnect need not produce ChildProcess 'close'.
    Promise.all([exited, disconnected, drained]).then(() => {
      if (startup === 'started') onEnd(exit);
    });
    stream.once('error', breakControl);
    stream.on('data', data => { if (startup !== 'failed') onData(data); });
    send({ program, args, options, recovery });
    submit = (op, params) => new Promise(resolve => {
      if (controlFailed || !child.connected) return resolve(false);
      const id = ++nextId;
      pending.set(id, resolve);
      send({ id, op, ...params });
    });
  } else {
    const require = createRequire(import.meta.url);
    const pty = require('node-pty');
    if (process.platform === 'darwin' && require('node-pty/package.json').version === '1.1.0') {
      // node-pty prefers a local build. Only touch the prebuild it actually loaded.
      const dir = join(dirname(require.resolve('node-pty/package.json')), 'prebuilds', `darwin-${process.arch}`);
      if (pty.native && require.cache[join(dir, 'pty.node')]?.exports === pty.native) {
        ensureDarwinHelper(join(dir, 'spawn-helper'));
      }
    }
    const terminal = pty.spawn(program, args, options);
    stream = terminal;
    started = Promise.resolve(terminal.pid);
    terminal.onExit(onEnd);
    terminal.on('data', onData);
    submit = (op, { data, cols, rows }) => {
      if (op === 'write') terminal.write(data);
      if (op === 'resize') terminal.resize(cols, rows);
      if (op === 'close') terminal.kill();
      return true;
    };
  }
  stream.on('error', error => {
    if (windows || !['EIO', 'EAGAIN'].includes(error.code)) failed = true;
  });
  async function perform(op, params = {}) {
    try {
      if ((!failed || op === 'close') && await submit(op, params)) return;
    } catch { /* Keep native diagnostics private. */ }
    throw new BridgeError(...failures[op]);
  }
  return {
    started, pause: () => stream.pause(), resume: () => stream.resume(),
    write: data => perform('write', { data }),
    resize: (cols, rows) => perform('resize', { cols, rows }),
    close: () => perform('close'),
  };
}
