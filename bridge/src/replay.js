import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { auditEntry, maxFrameBytes, uuid } from './protocol.js';

// Offline JSON in, JSON out. Deliberately no broker, PTY, terminal emulator,
// shell or viewer dependency. Program text never becomes terminal commands.
export class Replay {
  constructor() {
    this.last = null;
    this.screen = null;
    this.paused = false;
  }

  apply(entry) {
    if (!auditEntry.safeParse(entry).success) throw new Error('Invalid audit entry.');
    const { brokerInstanceId, sessionId, sequence, previous, screen, ...fields } = entry;
    if (this.last !== null && (this.instance !== brokerInstanceId || this.session !== sessionId ||
        sequence <= this.last)) throw new Error('Mixed or out-of-order recording.');
    this.instance = brokerInstanceId;
    this.session = sessionId;
    let gap = previous !== this.last;
    this.last = sequence;
    if (gap || entry.event === 'privacy') this.screen = null;
    if (entry.event === 'privacy') this.paused = entry.action === 'pause';
    if (screen) {
      if (this.paused) throw new Error('Content inside a private interval.');
      if (!screen.incremental) {
        if (screen.lines.length !== screen.size.rows || screen.grid.length !== screen.size.rows) {
          throw new Error('Invalid recorded dimensions.');
        }
        this.screen = screen;
      } else if (this.screen && screen.baseRevision === this.screen.revision &&
          screen.revision > screen.baseRevision && this.screen.buffer === screen.buffer &&
          screen.size.cols === this.screen.size.cols && screen.size.rows === this.screen.size.rows) {
        const { baseRevision, changes, ...state } = screen;
        const grid = this.screen.grid.slice(), lines = this.screen.lines.slice();
        for (const { row, text, cells } of changes) {
          if (row >= lines.length) throw new Error('Invalid recorded row.');
          lines[row] = text;
          grid[row] = cells;
        }
        this.screen = { ...state, incremental: false, lines, grid };
      } else {
        this.screen = null;
        gap = true;
      }
    }
    return { ...fields, brokerInstanceId, sessionId, sequence, previous, paused: this.paused, gap,
      ...(screen ? { screen: this.screen } : {}) };
  }
}

async function main() {
  const [, , option, session] = process.argv;
  if (option && (option !== '--session' || !uuid.safeParse(session).success || process.argv.length !== 4)) {
    throw new Error('Invalid session selector.');
  }
  const replay = new Replay();
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (Buffer.byteLength(line) >= maxFrameBytes) throw new Error('Oversized entry.');
    const entry = JSON.parse(line);
    if (session && entry.sessionId !== session) continue;
    const result = replay.apply(entry);
    if (!process.stdout.write(JSON.stringify(result) + '\n')) await once(process.stdout, 'drain');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Invalid recording or session selection. Use one ordered JSONL timeline per session and instance.');
    process.exitCode = 1;
  });
}
