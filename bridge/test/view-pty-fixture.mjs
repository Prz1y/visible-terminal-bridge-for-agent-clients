import { setTimeout as delay } from 'node:timers/promises';
import { startPty as native } from '../src/pty.js';

// Delay only the startup acknowledgement for chosen test processes. This
// lets the independent client disconnect or revoke before view launch
// deterministically, and gives fast exits a chance to precede creation.
export function startPty(options, onData, onEnd) {
  let finish;
  const ended = new Promise(resolve => { finish = resolve; });
  const backend = native(options, onData, exit => { onEnd(exit); finish(); });
  if (options.args.includes('VTB_WAIT_VIEW_EXIT')) {
    return { ...backend, started: backend.started.then(async pid => { await ended; return pid; }) };
  }
  if (!options.args.includes('VTB_DELAY_VIEW_START')) return backend;
  return { ...backend, started: Promise.all([backend.started, delay(800)]).then(([pid]) => pid) };
}
