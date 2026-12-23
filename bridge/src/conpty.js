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

function terminate() {
  try {
    if (!ended && terminal) terminal.kill();
  } finally {
    process.exit(1);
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
    process.send({ exitCode: code }, () => process.exit(0));
  });
}

async function ownerGone() {
  if (orphaned) return;
  orphaned = true;
  if (!terminal || ended || closing || !recovery) return terminate();
  try {
    terminal.pause();
    forward.dispose();
    const { keepTerminal } = await import('./recovery.js');
    await keepTerminal(terminal, recovery, () => ended);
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
    process.exit(1);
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
    if (process.connected) process.send({ fault: true }, error => { if (error) ownerGone(); });
  });
  process.send({ pid: terminal.pid }, error => { if (error) ownerGone(); });
  // A single ordered channel. Acknowledge only after node-pty accepts
  // the operation. Never forward exception text, argv, input or environment.
  process.on('message', ({ op, data, cols, rows }) => {
    if (ended || orphaned) return;
    let ok = true;
    try {
      if (op === 'write') terminal.write(data);
      else if (op === 'resize') terminal.resize(cols, rows);
      else if (op === 'close') {
        terminal.kill();
        closing = true;
      } else throw new Error();
    } catch {
      ok = false;
    }
    if (process.connected && !ended) process.send({ ok }, error => { if (error) ownerGone(); });
  });
});
