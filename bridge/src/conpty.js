// Private child of the broker. node-pty 1.1.0 leaves a conout worker and
// native handles behind on normal Windows exit. Bound them to one process
// lifetime. No listener, reconnect, screen, credentials or session registry.
import { spawn } from 'node-pty';

let terminal;
let ended = false;

function finish(code) {
  if (ended) return;
  ended = true;
  if (!process.connected) process.exit(0);
  // Flush the data pipe before closing the control channel.
  process.stdout.write('', () => process.send({ exitCode: code }, () => process.exit(0)));
}

function ownerGone() {
  if (!ended && terminal) terminal.kill();
  process.exit(1);
}

process.once('disconnect', ownerGone);
process.stdout.on('error', ownerGone);
process.once('message', ({ program, args, options }) => {
  try {
    terminal = spawn(program, args, { ...options, useConpty: true, useConptyDll: true });
  } catch {
    process.exit(1);
  }
  terminal.onData(data => {
    if (!process.stdout.write(data)) terminal.pause();
  });
  process.stdout.on('drain', () => terminal.resume());
  terminal.onExit(({ exitCode }) => finish(exitCode));
  terminal.on('error', () => process.send({ fault: true }));
  process.send({ pid: terminal.pid });
  // A single ordered channel. Acknowledge only after node-pty accepts
  // the operation. Never forward exception text, argv, input or environment.
  process.on('message', ({ op, data, cols, rows }) => {
    if (ended) return;
    try {
      if (op === 'write') terminal.write(data);
      else if (op === 'resize') terminal.resize(cols, rows);
      else if (op === 'close') terminal.kill();
      else throw new Error();
      process.send({ ok: true });
    } catch {
      process.send({ ok: false });
    }
  });
});
