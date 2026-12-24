// Private child of the broker. node-pty 1.1.0 leaves a conout worker and
// native handles behind on normal Windows exit. Bound them to one process
// lifetime. Only explicit, bounded owner-loss recovery can promote this helper.
import { spawn } from 'node-pty';

let terminal;
let ended = false;
let closing = false;
let orphaned = false;
let recovery;
let forward;

let closure;

// node-pty queues kill until its conout socket delivers the first data.
// Keep the helper alive for that deferred kill and exit notification.
function closeTerminal() {
  if (!terminal || ended) return Promise.resolve(true);
  return closure ??= new Promise(resolve => {
    const complete = confirmed => {
      clearTimeout(timer);
      listener.dispose();
      resolve(confirmed);
    };
    const timer = setTimeout(() => complete(false), 6000);
    const listener = terminal.onExit(() => complete(true));
    try {
      // There is no output consumer during shutdown. Drain the worker.
      terminal.resume();
      if (!closing) {
        terminal.kill();
        closing = true;
      }
    } catch {
      complete(false);
    }
  });
}

async function terminate() {
  await closeTerminal();
  process.exit(1);
}

function report(message, done) {
  if (!process.connected) return ownerGone();
  try {
    process.send(message, error => {
      if (error) ownerGone();
      else done?.();
    });
  } catch {
    ownerGone();
  }
}

function finish(code) {
  if (ended) return;
  ended = true;
  if (orphaned) return;
  if (!process.connected) process.exit(0);
  // Flush the data pipe before closing the control channel.
  process.stdout.write('', () => {
    if (!process.connected) process.exit(0);
    report({ exitCode: code ?? null }, () => process.exit(0));
  });
}

async function ownerGone() {
  if (orphaned) return;
  orphaned = true;
  const ownerLostAt = performance.now();
  if (!terminal || ended || closing || !recovery) return terminate();
  try {
    terminal.pause();
    forward.dispose();
    const { keepTerminal } = await import('./recovery.js');
    await keepTerminal(terminal, recovery, () => ended, closeTerminal, ownerLostAt);
  } catch {
    terminate();
  }
}

process.once('disconnect', ownerGone);
process.stdout.on('error', ownerGone);
process.once('message', ({ program, args, options, recovery: policy }) => {
  try {
    terminal = spawn(program, args, { ...options, useConpty: true, useConptyDll: true });
  } catch {
    // Only an explicit native spawn failure establishes a known failed
    // creation. Losing this acknowledgement leaves startup uncertain.
    return report({ spawnFailed: true }, () => process.exit(1));
  }
  recovery = policy;
  forward = terminal.onData(data => {
    if (!orphaned && !process.stdout.write(data)) terminal.pause();
  });
  process.stdout.on('drain', () => { if (!orphaned) terminal.resume(); });
  terminal.onExit(({ exitCode }) => finish(exitCode));
  terminal.on('error', () => {
    if (ended) return;
    if (orphaned) return terminate();
    report({ fault: true });
  });
  report({ pid: terminal.pid });
  // A single ordered channel. Acknowledge only after node-pty accepts
  // the operation. Never forward exception text, argv, input or environment.
  process.on('message', ({ id, op, data, cols, rows }) => {
    if (orphaned) return;
    let ok = false;
    if (!ended && closing) ok = op === 'close';
    else if (!ended) {
      try {
        if (op === 'write') terminal.write(data);
        else if (op === 'resize') terminal.resize(cols, rows);
        else if (op === 'close') {
          terminal.kill();
          closing = true;
        } else throw new Error();
        ok = true;
      } catch { /* Keep native diagnostics private. */ }
    }
    report({ id, ok });
  });
});
