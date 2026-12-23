import { requireValue } from './errors.js';

export const capacityBytes = 16 * 1024 * 1024;

// Opt-in, per-PTY UTF-8 output. Offsets are absolute byte positions, not
// screen revisions. No per-reader queue, filesystem or input tap.
export class OutputBuffer {
  first = 0;
  end = 0;

  clear() {
    this.buffer = undefined;
    // Invalidate even a reader caught up exactly at a privacy boundary.
    // Bytes received in private mode never contribute to this counter.
    this.first = ++this.end;
  }

  continuation(offset) {
    return (this.buffer[offset % capacityBytes] & 0xc0) === 0x80;
  }

  append(data) {
    if (!data) return;
    const bytes = Buffer.from(data);
    this.buffer ??= Buffer.alloc(capacityBytes);
    this.end += bytes.length;
    const part = bytes.subarray(-capacityBytes);
    const pos = (this.end - part.length) % capacityBytes;
    const n = part.copy(this.buffer, pos);
    if (n < part.length) part.copy(this.buffer, 0, n);
    this.first = Math.max(this.first, this.end - capacityBytes);
    while (this.first < this.end && this.continuation(this.first)) this.first++;
  }

  read({ after = 0, limit = 4096 }) {
    requireValue(after <= this.end, 'INVALID_CURSOR', 'Output cursor is ahead of this session.');
    const start = Math.max(after, this.first);
    requireValue(start === this.end || !this.continuation(start),
      'INVALID_CURSOR', 'Use next from the previous UTF-8 output page.');
    let next = Math.min(start + limit, this.end);
    while (next > start && next < this.end && this.continuation(next)) next--;
    let text = '';
    if (next > start) {
      const pos = start % capacityBytes;
      const n = next - start;
      const bytes = this.buffer.subarray(pos, pos + n);
      // A single glyph can span the physical end of the circular buffer.
      text = (bytes.length === n ? bytes : Buffer.concat([bytes, this.buffer.subarray(0, n - bytes.length)])).toString();
    }
    return { capacityBytes, first: this.first, start, next, end: this.end,
      gap: start !== after, more: next < this.end, text };
  }
}
