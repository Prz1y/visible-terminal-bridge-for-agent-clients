import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { TerminalSession } from '../src/session.js';
import { plainLine, styledLine } from '../src/screen.js';
import { subscribe, unsubscribe } from '../src/subscriptions.js';
import { contract, event } from '../src/protocol.js';

const session = new TerminalSession({ name: 'fixture', program: 'synthetic', rows: 4, cols: 20 });
const input = [];
session.pid = process.pid;
session.pty = { async write(data) { input.push(data); }, async resize() {} };
const read = options => session.snapshot({ structured: true, ...options });
const write = async data => {
  session.enqueueOutput(data);
  await session.pending;
};

function reader() {
  const socket = new EventEmitter();
  const events = [];
  const context = {
    events, abort: new AbortController(), peer: { socket },
    access: { role: 'observer', principalId: randomUUID(), permissions: ['read'] },
    notify({ session: target, viewId }, name, payload) {
      const message = {
        event: name, runtimeId: '0'.repeat(24), brokerInstanceId: broker, sequence: events.length + 1,
        sessionId: target.id, viewId, ...payload,
      };
      event.parse(message);
      events.push(message);
    },
  };
  return context;
}
const broker = randomUUID();

// Apply only public wire fields. Never accept an older or different base.
function apply(previous, update) {
  if (!update.incremental) return update;
  assert.equal(previous.id, update.id);
  assert.equal(previous.revision, update.baseRevision);
  const { baseRevision, changes, ...rest } = update;
  const lines = [...previous.lines], grid = [...previous.grid];
  for (const { row, text, cells } of changes) {
    lines[row] = text;
    grid[row] = cells;
  }
  return { ...rest, lines, grid, incremental: false };
}

try {
  await write('\x1b[?1;66;1000;1004;1006;2004h\x1b[?25l\x1b[1;4;38;2;10;20;30;48;5;44m界Ae\u0301\x1b[0m\x1b[6n');
  const first = await read();
  contract.snapshot.result.parse(first);
  assert.deepEqual(first.cursor, { row: 0, col: 4, visible: false });
  assert.deepEqual(first.modes, {
    applicationCursorKeys: true, applicationKeypad: true, bracketedPaste: true,
    mouseTracking: 'vt200', sendFocus: true, sgrMouse: true,
  });
  const row = first.grid[0];
  assert.deepEqual(row.runs[0], { width: 2, cells: ['界'], styles: ['bold', 'underline'], fg: '#0a141e', bg: 44 });
  assert.deepEqual(row.runs[1].cells, ['A', 'e\u0301']);
  assert.equal(plainLine(row, 1), '');
  assert.equal(plainLine(row, 3), '界A');
  assert.equal(plainLine(row, 4), '界Ae\u0301');
  const frame = session.frame();
  assert.deepEqual(frame.grid, first.grid);
  assert.equal(frame.rows[0], styledLine(row));
  assert.equal(frame.rows[0].replace(/\x1b\[[\d;]+m/g, '').trimEnd(), first.lines[0]);
  assert.deepEqual(input, ['\x1b[1;5R']);
  assert.ok(!frame.rows.join('').includes('[6n'));
  assert.equal((await session.snapshot()).grid, undefined);
  console.log('PASS Unicode cells, RGB and palette styles, cursor, modes, clipped rendering and one broker device reply');

  await write('\r\x1b[33m界\x1b[0m');
  const style = await read({ since: first.revision });
  assert.equal(style.changes.length, 1);
  assert.equal(style.changes[0].text, first.lines[0]);
  const updated = apply(first, style);
  assert.deepEqual(updated, await read());
  await write('\x1b[3;2HXY\x1b[?25h');
  const next = await read({ since: updated.revision });
  contract.snapshot.result.parse(next);
  assert.throws(() => apply(first, next), assert.AssertionError);
  assert.deepEqual(apply(updated, next), await read());
  assert.equal((await read({ since: 999999 })).incremental, false);
  assert.equal((await read({ since: first.revision, history: 1 })).incremental, false);
  console.log('PASS style-only and text deltas reproduce full models, stale order rejected, missing base resynchronized');

  await write('\x1b[2J\x1b[H\u0301X\x1b[2;3H\u0301');
  const plain = await session.snapshot();
  const isolatedMarks = await read();
  assert.deepEqual(plain.lines, isolatedMarks.lines);
  assert.deepEqual(isolatedMarks.lines.slice(0, 2), ['\u0301X', '  \u0301']);
  assert.deepEqual(isolatedMarks.grid[0].runs[0].cells.slice(0, 2), ['\u0301', 'X']);
  assert.equal(isolatedMarks.grid[1].runs[0].cells[2], '\u0301');
  await write('\x1b[1;2HY');
  const markDelta = await read({ since: isolatedMarks.revision });
  assert.deepEqual(apply(isolatedMarks, markDelta), await read());
  const textDelta = await session.snapshot({ since: plain.revision });
  const textLines = [...plain.lines];
  for (const { row, text } of textDelta.changes) textLines[row] = text;
  assert.deepEqual(textLines, (await read()).lines);
  await write('\x1b[3J\x1b[2J\x1b[H\u0301\r\n1\r\n2\r\n3\r\n4');
  assert.deepEqual((await read({ history: 1 })).history, ['\u0301']);
  console.log('PASS standalone combining marks retain their terminal columns in text, grid, history and deltas');

  // Shell echo can arrive as many small chunks during one observed input.
  // Internal matching must not consume the caller's bounded snapshot history.
  const base = await read();
  const waiting = session.waitFor({ text: 'MATCH_DONE', timeoutMs: 2000 });
  for (let n = 0; n < 16; n++) await write('\r' + String(n));
  await write('\rMATCH_DONE');
  assert.ok((await waiting).matched);
  const afterWait = await read({ since: base.revision });
  assert.equal(afterWait.incremental, true);
  assert.deepEqual(apply(base, afterWait), await read());
  console.log('PASS internal marker checks preserve the previously issued snapshot across fragmented output');

  let before = await read();
  await write('\x1b[?1049hTUI\x1b[?1049l');
  assert.equal((await read({ since: before.revision })).incremental, false);
  await write('\x1b[?1049h\x1b[2J\x1b[HTUI');
  assert.equal((await read()).buffer, 'alternate');
  await write('\x1b[?1049l\x1b[2J\x1b[H00\r\n11\r\n22\r\n33\r\n44\r\n55');
  assert.deepEqual((await read({ history: 2 })).history, ['00', '11']);
  before = await read();
  await session.resize(24, 5);
  await session.resize(20, 4);
  assert.equal((await read({ since: before.revision })).incremental, false);
  before = await read();
  for (let i = 0; i < 16; i++) {
    await write(String(i));
    await read();
  }
  assert.equal((await read({ since: before.revision })).incremental, true);
  for (let i = 0; i < 20; i++) {
    await write(String(i));
    await read();
  }
  assert.equal((await read({ since: before.revision })).incremental, false);
  console.log('PASS alternate buffer round trip, resize round trip, bounded history and 32-frame cache retention/eviction');

  // Soft-wrapped rows join logically for matchCount and waitFor, while hard
  // line breaks remain separated. Bursts >8 frames retain afterRevision bases.
  await write('\x1b[3J\x1b[2J\x1b[H');
  const wrapBase = await read();
  await write('HARD_A\r\nHARD_B\r\n');
  assert.equal(session.display.matchCount(session.revision, 'HARD_AHARD_B'), 0);
  assert.equal(session.display.matchCount(session.revision, 'HARD_A\nHARD_B'), 1);
  const wrapWait = session.waitFor({ text: 'SOFT_WRAPPED_MARKER_987654321', afterRevision: wrapBase.revision, timeoutMs: 2000 });
  for (let i = 0; i < 12; i++) {
    await write(`burst_${i}\r\n`);
    await read();
  }
  await write('SOFT_WRAPPED_MARKER_987654321');
  const wrapResult = await wrapWait;
  assert.equal(wrapResult.matched, true);
  assert.equal(session.display.matchCount(session.revision, 'SOFT_WRAPPED_MARKER_987654321'), 1);
  const wrapAfter = await read({ since: wrapBase.revision });
  assert.equal(wrapAfter.incremental, true);
  // Submission anchor ignores prior matches that scroll off the 4-row viewport
  // and matches wrapped output after a wrapped echo.
  await write('\x1b[3J\x1b[2J\x1b[HOLD_WRAP_MARKER_12345\r\n$ ');
  const anchor = session.display.createAnchor('OLD_WRAP_MARKER_12345');
  assert.ok(anchor && anchor.baseline === 0);
  await write('echo OLD_WRAP_MARKER_12345\r\n');
  assert.equal(session.display.matchCountAfterAnchor(anchor, session.revision, 'OLD_WRAP_MARKER_12345').count, 1);
  await write('pad1\r\npad2\r\npad3\r\nOLD_WRAP_MARKER_12345\r\n$ ');
  assert.equal(session.display.matchCountAfterAnchor(anchor, session.revision, 'OLD_WRAP_MARKER_12345').count, 2);
  anchor.marker.dispose();
  console.log('PASS soft-wrapped logical matching, burst >8 frame retention and scroll-safe submission anchor');

  const fast = reader(), slow = reader();
  const { subscriptionId, snapshot } = await subscribe(fast, session);
  const delayed = await subscribe(slow, session);
  await assert.rejects(subscribe(slow, session), { code: 'ALREADY_SUBSCRIBED' });
  assert.throws(() => unsubscribe(slow, subscriptionId), { code: 'SUBSCRIPTION_NOT_FOUND' });
  slow.peer.socket.writableNeedDrain = true;
  const owner = randomUUID();
  const { control } = session.acquire('writer', owner);
  for (let i = 0; i < 3; i++) {
    const painted = once(session, 'paint');
    await write('\r\nscreen' + i);
    await painted;
  }
  assert.deepEqual(slow.events.map(item => item.kind), ['control']);
  assert.equal(slow.peer.socket.listenerCount('drain'), 1);
  assert.deepEqual(fast.events.map(item => item.kind), ['control', 'change', 'change', 'change']);
  const rebuilt = fast.events.slice(1).reduce((last, message) => apply(last, message.snapshot), snapshot);
  assert.deepEqual(rebuilt, await read());
  slow.peer.socket.writableNeedDrain = false;
  slow.peer.socket.emit('drain');
  assert.deepEqual(slow.events.at(-1).snapshot, rebuilt);
  assert.equal(slow.events.at(-1).subscriptionId, delayed.subscriptionId);
  assert.deepEqual(session.info().control, control);
  assert.deepEqual(session.info().size, { cols: 20, rows: 4 });
  assert.equal(input.length, 1);
  unsubscribe(fast, subscriptionId);
  const resumed = await subscribe(fast, session, rebuilt.revision);
  assert.equal(resumed.snapshot.incremental, true);
  slow.abort.abort();
  assert.equal(slow.subscriptions.size, 0);
  const lastPublic = session.revision;
  const principalId = randomUUID(), viewId = randomUUID();
  const human = { access: { principalId, role: 'human', permissions: ['private-input'] }, viewer: { viewId } };
  await session.privacy(human, viewId, true, () => {});
  const secret = randomUUID();
  await write(secret);
  session.emit('paint');
  assert.equal(fast.events.at(-1).snapshot, undefined);
  await assert.rejects(subscribe(reader(), session), { code: 'PRIVATE_SESSION' });
  await assert.rejects(session.privacy(human, viewId, false, () => {}), { code: 'PRIVATE_RESIDUE' });
  await write('\x1b[3J\x1b[2J\x1b[H\u0301');
  await assert.rejects(session.privacy(human, viewId, false, () => {}), { code: 'PRIVATE_RESIDUE' });
  await write('\r\n\r\n\r\n\r\n\x1b[2J\x1b[H');
  await assert.rejects(session.privacy(human, viewId, false, () => {}), { code: 'PRIVATE_RESIDUE' });
  await write('\x1b[3J\x1b[2J\x1b[H ');
  await assert.rejects(session.privacy(human, viewId, false, () => {}), { code: 'PRIVATE_RESIDUE' });
  await write('\x1b[3J\x1b[2J\x1b[H');
  await session.privacy(human, viewId, false, () => {});
  assert.equal(fast.events.at(-1).snapshot.incremental, false);
  assert.equal((await read({ since: lastPublic })).incremental, false);
  assert.ok(!JSON.stringify(fast.events).includes(secret.slice(0, 8)));
  session.status = 'lost';
  session.emit('end');
  assert.equal(fast.events.at(-1).kind, 'lost');
  fast.abort.abort();
  console.log('PASS independent readers, backpressure with one resync, control, disconnect, privacy reset and terminal loss');
} finally {
  session.dispose();
}
