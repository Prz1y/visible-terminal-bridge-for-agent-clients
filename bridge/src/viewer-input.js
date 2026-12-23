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
const partialSequence = /^\x1b(?:\[|O)[\x20-\x3f]{0,64}$/;
const fullSequence = /^\x1b(?:\[|O)[\x20-\x3f]{0,64}[\x40-\x7e]/;
const focusOrReport = /^\x1b\[(?:[IO]|\??\d+;\d+R|[?>][\d;]*c|0n)$/;
// Modified F3 shares the CPR suffix. The viewer never queries the host's
// cursor, so preserve the key when those encodings are indistinguishable.
const modifiedF3 = /^\x1b\[1;[2-8]R$/;

export function viewerInput({ keys, paste, mouse, warning }) {
  let pending = '';
  let discarded = 0;
  let pasted = null;
  let overflow = false;
  let invalidated = false;
  let escapeTimer;

  function consume(length) {
    pending = pending.slice(length);
    discarded = Math.max(0, discarded - length);
  }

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
        consume(length);
        if (end < 0) return;
        consume(END.length);
        const value = pasted;
        const notice = invalidated ? 'Input mode changed during paste. Nothing sent.' :
          overflow ? 'Paste too large. Nothing sent.' : '';
        pasted = null;
        overflow = false;
        invalidated = false;
        if (notice) warning(notice);
        else paste(value);
        continue;
      }
      const esc = pending.indexOf('\x1b');
      if (esc !== 0) {
        const length = esc < 0 ? pending.length : esc;
        const text = pending.slice(Math.min(discarded, length), length);
        consume(length);
        if (text) keys(text);
        continue;
      }
      // Only a bare Escape is a complete ordinary key. Hold a partial CSI
      // or SS3 until completion, even across slow or fragmented input reads.
      if (pending === '\x1b') {
        escapeTimer = setTimeout(() => {
          const skip = discarded > 0;
          consume(1);
          if (!skip) keys('\x1b');
        }, 30);
        return;
      }
      if (partialSequence.test(pending)) return;
      const sequence = fullSequence.exec(pending)?.[0] ?? '\x1b';
      const skip = discarded > 0;
      consume(sequence.length);
      if (sequence === START) {
        pasted = '';
        invalidated = skip;
      } else if (!skip && sequence !== END && (!focusOrReport.test(sequence) || modifiedF3.test(sequence))) {
        const event = /^\x1b\[<(\d+);(\d+);(\d+)[Mm]$/.exec(sequence);
        if (event) mouse(sequence, Number(event[1]), Number(event[2]), Number(event[3]));
        else keys(sequence);
      }
    }
  }
  function invalidate() {
    clearTimeout(escapeTimer);
    if (pasted !== null) {
      // Consume the rest as data. A late terminator must not turn an
      // interrupted private paste into ordinary keys or prefix commands.
      pasted = '';
      while (pending && !END.startsWith(pending)) pending = pending.slice(1);
      invalidated = true;
    }
    // Retain enough framing to consume any delayed continuation of an
    // interrupted control sequence, without sending its buffered bytes.
    discarded = pending.length;
  }

  return { write, invalidate, dispose() { clearTimeout(escapeTimer); pending = ''; discarded = 0; pasted = null; } };
}
