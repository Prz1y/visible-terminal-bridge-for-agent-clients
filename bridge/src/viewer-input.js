import { requireValue } from './errors.js';

// Unset clients omit the option completely for older protocol 2 brokers.
// A client can request stricter behavior, never loosen the broker default.
export function autoTakeover(value = process.env.VTB_AUTO_TAKEOVER) {
  requireValue(value === undefined || value === '1' || value === '0',
    'INVALID_TAKEOVER', 'Set VTB_AUTO_TAKEOVER to 1 (default) or 0 (explicit takeover during an agent lease).');
  return value !== '0';
}

// Parse only terminal-generated framing. Ordinary keys, including arrow
// sequences and a standalone Escape, remain application input.
const START = '\x1b[200~';
const END = '\x1b[201~';
const MAX_PASTE = 1024 * 1024;
const focusOrReport = /^\x1b\[(?:[IO]|\??\d+;\d+R|[?>][\d;]*c|0n)$/;
// Modified F3 shares the CPR suffix. The viewer never queries the host's
// cursor, so preserve the key when those encodings are indistinguishable.
const modifiedF3 = /^\x1b\[1;[2-8]R$/;

export function viewerInput({ keys, paste, mouse, warning }) {
  let pending = '';
  let pasted = null;
  let overflow = false;
  let invalidated = false;
  let escapeTimer;

  function write(data) {
    clearTimeout(escapeTimer);
    pending += data;
    while (pending) {
      if (pasted !== null) {
        const end = pending.indexOf(END);
        // Keep a possible partial terminator, including Ctrl+] in the paste
        // body as ordinary data. Never interpret it as an attach shortcut.
        const length = end < 0 ? Math.max(0, pending.length - END.length + 1) : end;
        if (pasted.length + length > MAX_PASTE) overflow = true;
        if (!overflow && !invalidated) pasted += pending.slice(0, length);
        pending = pending.slice(length);
        if (end < 0) return;
        pending = pending.slice(END.length);
        if (invalidated) warning('Input mode changed during paste. Nothing sent.');
        else if (overflow) warning('Paste too large. Nothing sent.');
        else paste(pasted);
        pasted = null;
        overflow = false;
        invalidated = false;
        continue;
      }
      const esc = pending.indexOf('\x1b');
      if (esc !== 0) {
        const length = esc < 0 ? pending.length : esc;
        keys(pending.slice(0, length));
        pending = pending.slice(length);
        continue;
      }
      if (pending === '\x1b' || /^\x1b\[[\x20-\x3f]{0,64}$/.test(pending)) {
        escapeTimer = setTimeout(() => {
          const remaining = pending;
          pending = '';
          keys(remaining);
        }, 30);
        return;
      }
      const sequence = /^\x1b\[[\x20-\x3f]{0,64}[\x40-\x7e]/.exec(pending)?.[0] ?? '\x1b';
      pending = pending.slice(sequence.length);
      if (sequence === START) pasted = '';
      else if (sequence !== END && (!focusOrReport.test(sequence) || modifiedF3.test(sequence))) {
        const event = /^\x1b\[<(\d+);(\d+);(\d+)[Mm]$/.exec(sequence);
        if (event) mouse(sequence, Number(event[1]), Number(event[2]), Number(event[3]));
        else keys(sequence);
      }
    }
  }
  function invalidate() {
    clearTimeout(escapeTimer);
    if (pasted === null) pending = '';
    else {
      // Consume the rest as data. A late terminator must not turn an
      // interrupted private paste into ordinary keys or prefix commands.
      pasted = '';
      while (pending && !END.startsWith(pending)) pending = pending.slice(1);
      invalidated = true;
    }
  }

  return { write, invalidate, dispose() { clearTimeout(escapeTimer); pending = ''; pasted = null; } };
}
