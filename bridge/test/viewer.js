// Exercise the real attach state machine with controlled protocol events and
// a second xterm to inspect the exact ANSI output. No broker or desktop.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import xterm from '@xterm/headless';
import { autoTakeover } from '../src/viewer-input.js';
import { attachTerminal } from '../src/attach.js';
import { ScreenState } from '../src/screen.js';
import { rolePermissions } from '../src/protocol.js';
import { TerminalSession } from '../src/session.js';
import { attachViewer, closeView, endViews, listViews, openView, resizeViewer, viewerReady } from '../src/views.js';

// Cover the default independently of the developer's environment.
delete process.env.VTB_AUTO_TAKEOVER;
const session = randomUUID();
const agent = randomUUID();
const shared = new xterm.Terminal({ cols: 110, rows: 8, allowProposedApi: true });
const screen = new ScreenState(shared);
const write = (terminal, data) => new Promise(resolve => terminal.write(data, resolve));
let revision = 0;
async function output(data) {
  await write(shared, data);
  return screen.read(++revision, true);
}
const initial = await output(Array.from({ length: 18 }, (_, index) => `LINE_${index}\r\n`).join('') +
  '\x1b[31m中文e\u0301\x1b[0m');
function control(owner, generation, viewId = null, state = {}) {
  return {
    owner, generation, viewId, private: false, disconnected: false, principalId: agent,
    agent: owner === 'agent' ? 'Viewer Agent' : null,
    expiresAt: owner === 'agent' ? new Date(Date.now() + 60000).toISOString() : null, ...state,
  };
}

async function fixture(role, source = initial, permissions = rolePermissions[role], { ready, beforeAttach } = {}) {
  const viewId = randomUUID();
  const tty = new xterm.Terminal({ cols: 110, rows: 9, allowProposedApi: true });
  const calls = [];
  const titles = [];
  const writes = [];
  tty.onTitleChange(title => titles.push(title));
  const input = Object.assign(new EventEmitter(), {
    isTTY: true, isRaw: false, setRawMode(value) { this.isRaw = value; }, setEncoding() {}, resume() {}, pause() {},
  });
  const output = Object.assign(new EventEmitter(), {
    isTTY: true, columns: tty.cols, rows: tty.rows, write(data) { writes.push(data); tty.write(data); },
  });
  const access = { principalId: randomUUID(), role, permissions, displayName: 'Operator' };
  let current = control('agent', 1);
  function frame(value) {
    return { ...value, id: session, name: 'NEVER_SHOW_IN_TITLE', size: { cols: 110, rows: 8 },
      status: 'running', control: current, private: current.private };
  }
  const client = Object.assign(new EventEmitter(), {
    hello: { access },
    snapshot: () => screen.snapshot(revision, { structured: true, history: 1000 }),
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'attach') {
        const first = frame(source);
        beforeAttach?.(setControl, value => event('frame', { frame: frame(value) }));
        return { frame: first, viewId, autoTakeover: params.autoTakeover };
      }
      if (method === 'view-ready') return ready ?? { state: 'attached' };
      if (method === 'snapshot') return client.snapshot();
      assert.equal(params.viewId, viewId);
      if (method === 'human-grant') setControl(control('available', current.generation + 1));
      if (method === 'human-takeover' || method === 'human-private') {
        setControl(control('human', current.generation + 1, viewId, { private: Boolean(params.active) }));
      }
      return { control: current };
    },
  });
  const event = (kind, extra) => client.emit('event', { sessionId: session, viewId, event: kind, ...extra });
  function setControl(next) {
    current = next;
    event('control', { control: current });
  }
  async function text() {
    await tick();
    await write(tty, '');
    const buffer = tty.buffer.active;
    return Array.from({ length: tty.rows }, (_, row) =>
      buffer.getLine(buffer.baseY + row).translateToString(true)).join('\n');
  }
  const done = attachTerminal(client, session, undefined, { input, output });
  await tick();
  assert.ok(input.isRaw);
  assert.equal(calls[0].params.rows, 8);
  const send = data => input.emit('data', data);
  return { client, tty, input, output, calls, setControl, titles, writes, text, send, event, viewId,
    render: value => event('frame', { frame: frame(value) }),
    typed: () => calls.filter(call => call.method === 'human-input').map(call => call.params.text).join(''),
    async close() {
      send('\x1dd');
      await done;
      assert.equal(input.isRaw, false);
      assert.equal(client.listenerCount('event'), 0);
      const result = await text();
      tty.dispose();
      return result;
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

// Wheel tracking belongs to the outer viewer. It must never grant the
// underlying program mouse support or acquire human control.
const up = '\x1b[<64;4;3M', down = '\x1b[<65;4;3M';
for (const role of ['human', 'observer']) {
  const reader = await fixture(role);
  const top = async () => (await reader.text()).split('\n')[0];
  const current = await top();
  assert.equal(reader.tty.modes.mouseTrackingMode, 'vt200');
  const { history } = reader.client.snapshot();
  reader.send(down + '\x1b[<66;4;3M\x1b[<64;4;3m\x1b[<64;4;9M\x1b[<0;4;3M\x1b[<0;4;3m');
  assert.equal(await top(), current);
  assert.equal(reader.calls.length, 2);
  reader.send('\x1b[<64;');
  reader.send('4;3M');
  assert.equal(await top(), history.at(-3));
  assert.match(await reader.text(), /History.*3 lines back/);
  reader.send('ignored\x03\x1b[A\x1b[<80;4;3M');
  assert.equal(await top(), history.at(-6));
  reader.send(up.repeat(4));
  assert.equal(await top(), history[0]);
  reader.render({ ...initial, revision: initial.revision + 1, grid: initial.grid.slice().reverse() });
  assert.equal(await top(), history[0]);
  reader.send(down.repeat(5));
  assert.match(await top(), /中文/);
  assert.doesNotMatch(await reader.text(), /lines back/);
  assert.deepEqual(reader.calls.map(c => c.method), ['attach', 'view-ready', 'snapshot']);
  reader.send(up);
  const frozen = await top();
  reader.send('\x1dc');
  assert.equal(await top(), frozen);
  assert.match(await reader.text(), /Copy \| 3 lines back/);
  assert.equal(reader.tty.modes.mouseTrackingMode, 'none');
  reader.send(down);
  assert.equal(await top(), frozen);
  reader.send('\x1b[5~');
  assert.equal(await top(), history[0]);
  reader.send('\x1b[6~\x1dl');
  assert.match(await top(), /中文/);
  assert.equal(reader.tty.modes.mouseTrackingMode, 'vt200');
  assert.equal(reader.typed(), '');
  await reader.close();
}
const pendingScroll = await fixture('human');
const response = deferred();
const page = pendingScroll.client.snapshot();
pendingScroll.client.snapshot = () => response.promise;
pendingScroll.send(up + up + down);
assert.equal(pendingScroll.calls.filter(c => c.method === 'snapshot').length, 1);
response.resolve(page);
assert.match(await pendingScroll.text(), /History.*3 lines back/);
pendingScroll.send('\x1b');
await delay(60);
assert.doesNotMatch(await pendingScroll.text(), /lines back/);
pendingScroll.client.snapshot = () => ({ ...page, history: [] });
pendingScroll.send(up);
assert.doesNotMatch(await pendingScroll.text(), /lines back/);
pendingScroll.client.snapshot = () => Promise.reject(Error('history unavailable'));
pendingScroll.send(up);
await pendingScroll.text();
pendingScroll.client.snapshot = () => page;
pendingScroll.send(up);
assert.match(await pendingScroll.text(), /History.*3 lines back/);
pendingScroll.send('\x1dl');
const late = deferred();
pendingScroll.client.snapshot = () => late.promise;
pendingScroll.send(up);
pendingScroll.setControl(control('human', 2, randomUUID(), { private: true }));
late.resolve({ ...page, history: ['PRIVATE_HISTORY'] });
pendingScroll.send(up);
assert.doesNotMatch(await pendingScroll.text(), /PRIVATE_HISTORY|lines back/);
assert.equal(pendingScroll.typed(), '');
await pendingScroll.close();
const noHistory = await fixture('human', initial, ['read', 'attach', 'human-input']);
noHistory.send(up + down);
assert.equal(noHistory.calls.length, 2);
assert.equal(noHistory.tty.modes.mouseTrackingMode, 'none');
await noHistory.close();
console.log('PASS direct wheel history, local scrolling, latest live frame, private boundaries and copy fallback');

// A held or manual viewer stays open on exit. Its final frame can arrive either
// side of the end event, even while a history request is outstanding.
for (const event of ['exit', 'lost']) {
  const reader = await fixture('observer');
  const pending = deferred();
  if (event === 'lost') reader.client.snapshot = () => pending.promise;
  reader.send(up);
  assert.match(await reader.text(), /History/);
  const final = { ...initial, revision: initial.revision + 1, grid: initial.grid.slice().reverse() };
  if (event === 'exit') reader.render(final);
  reader.event(event, { info: { exit: event === 'exit' ? { exitCode: 17 } : null,
    ...(event === 'exit' ? { exitedAt: '2026-12-25T16:12:20.000Z' } : { lostAt: '2026-12-25T16:12:20.000Z' }) } });
  if (event === 'lost') {
    reader.render(final);
    pending.resolve({ grid: initial.grid, history: ['STALE_ROW'] });
  }
  const visible = await reader.text();
  assert.match(visible, /^中文/);
  assert.match(visible, event === 'exit' ? /Exited \(17\) \d\d:\d\d:\d\d/ : /PTY lost\. Outcome unknown\. \d\d:\d\d:\d\d/);
  assert.doesNotMatch(visible, /STALE_ROW/);
  // Wheel history stays available after exit so scrollback and copy work.
  assert.equal(reader.tty.modes.mouseTrackingMode, 'vt200');
  await reader.close();
}
console.log('PASS final output on exit or loss supersedes frozen and pending history');

// Ended viewer supports wheel scrollback, PgUp/PgDn, Ctrl+] c copy mode, and
// ignores accidental keys while dismissing cleanly on Enter, q, or Ctrl+] d.
for (const dismiss of ['\r', 'q', '\x1dd']) {
  const ended = await fixture('human');
  const { history } = ended.client.snapshot();
  ended.event('exit', { info: { exit: { exitCode: 0 }, exitedAt: '2026-12-25T08:09:10.000Z' } });
  const bar = (await ended.text()).split('\n').at(-1);
  assert.match(bar, /Exited \(0\) \d\d:\d\d:\d\d/);
  assert.match(bar, /Ctrl\+\] c Copy/);
  assert.match(bar, /Enter\/q Close/);
  assert.equal(ended.tty.modes.mouseTrackingMode, 'vt200');
  // Ordinary keys, Ctrl+C, arrows, and paste do not close or send input.
  ended.send('x\x03\x1b[A\x1b[200~pasted\x1b[201~');
  assert.equal(ended.typed(), '');
  // Mouse wheel scrolls history while ended.
  ended.send(up);
  assert.match(await ended.text(), /History \| 3 lines back/);
  assert.equal((await ended.text()).split('\n')[0], history.at(-3));
  ended.send(down);
  assert.doesNotMatch(await ended.text(), /lines back/);
  // PgUp opens scrollback and Esc returns to final screen without closing.
  ended.send('\x1b[5~');
  assert.match(await ended.text(), /Copy \|/);
  ended.send('\x1b');
  await delay(60);
  assert.doesNotMatch(await ended.text(), /lines back/);
  // Ctrl+] c enters copy mode, turns off mouse tracking, ignores q/Enter, and Esc exits copy mode.
  ended.send('\x1dc');
  assert.match(await ended.text(), /Copy \| 0 lines back/);
  assert.equal(ended.tty.modes.mouseTrackingMode, 'none');
  ended.send('q\r');
  ended.send('\x1b[5~');
  assert.match(await ended.text(), /Copy \| 8 lines back/);
  ended.send('\x1dl');
  assert.doesNotMatch(await ended.text(), /lines back/);
  assert.equal(ended.tty.modes.mouseTrackingMode, 'vt200');
  assert.equal(ended.typed(), '');
  // Explicit dismiss closes cleanly.
  ended.send(dismiss);
  await tick();
  assert.equal(ended.input.isRaw, false);
  assert.equal(ended.client.listenerCount('event'), 0);
  ended.tty.dispose();
}
console.log('PASS exited viewer wheel scrollback, PgUp/PgDn, copy mode and explicit dismissal');

const pendingReady = deferred();
const opening = await fixture('human', initial, rolePermissions.human, { ready: pendingReady.promise });
assert.match(await opening.text(), /Opening\.\.\./);
opening.send('BEFORE_READY\x1dt\x1dp');
opening.output.columns = 95;
opening.output.rows = 12;
opening.tty.resize(95, 12);
opening.output.emit('resize');
assert.deepEqual(opening.calls.map(call => call.method), ['attach', 'view-ready']);
opening.send('\x1b[20');
pendingReady.resolve({ state: 'attached' });
await tick();
assert.equal(opening.calls.at(-1).method, 'resize');
assert.deepEqual(opening.calls.at(-1).params, { viewId: opening.viewId, cols: 95, rows: 11 });
opening.send('0~STALE\x1dd\x1b[201~');
opening.send('FIRST');
assert.equal(opening.typed(), 'FIRST');
await opening.close();

const readyPrefix = deferred();
const brokenShortcut = await fixture('human', initial, rolePermissions.human, { ready: readyPrefix.promise });
brokenShortcut.send('\x1d');
readyPrefix.resolve({ state: 'attached' });
await tick();
brokenShortcut.send('t');
assert.equal(brokenShortcut.typed(), 't');
brokenShortcut.send('\x1d');
brokenShortcut.setControl(control('available', 5));
brokenShortcut.send('p');
assert.equal(brokenShortcut.typed(), 'tp');
assert.ok(!brokenShortcut.calls.some(c => ['human-takeover', 'human-private'].includes(c.method)));
await brokenShortcut.close();

const failedReady = deferred();
const rejectedWindow = await fixture('human', initial, rolePermissions.human, { ready: failedReady.promise });
failedReady.resolve({ state: 'failed', reason: 'stale\x1b[2J\rview' });
await tick();
await rejectedWindow.close();
assert.equal(rejectedWindow.writes.at(-1), 'Viewer failed: stale[2Jview\n');

const neverReady = new Promise(() => {});
const cancelOpening = await fixture('human', initial, rolePermissions.human, { ready: neverReady });
const cancelled = await Promise.race([cancelOpening.close(), delay(250).then(() => 'timeout')]);
assert.match(cancelled, /Detached/);
const eof = await fixture('human', initial, rolePermissions.human, { ready: neverReady });
eof.input.emit('end');
await tick();
assert.equal(eof.input.isRaw, false);
await eof.close();

const staleInitial = await fixture('observer', initial, rolePermissions.observer, {
  beforeAttach(setControl, render) {
    render(initial);
    setControl(control('human', 2, randomUUID(), { private: true }));
  },
});
assert.doesNotMatch(staleInitial.writes.join(''), /LINE_|中文/);
assert.match(await staleInitial.text(), /PRIVATE/);
await staleInitial.close();
// The attach reply and a control event can share one read even on an
// otherwise idle PTY. Do not wait for another screen update to draw it.
const grouped = await fixture('human', initial, rolePermissions.human, {
  beforeAttach(setControl) { setControl(control('available', 2)); },
});
assert.match(await grouped.text(), /LINE_17/);
assert.match(await grouped.text(), /AVAILABLE/);
await grouped.close();
const crossed = await fixture('observer', initial, rolePermissions.observer, {
  beforeAttach(setControl) {
    setControl(control('human', 2, randomUUID(), { private: true }));
    setControl(control('available', 3));
  },
});
assert.doesNotMatch(crossed.writes.join(''), /LINE_|中文/);
crossed.render(await output('\x1b[2J\x1b[HNEW_PUBLIC_FRAME'));
assert.match(await crossed.text(), /NEW_PUBLIC_FRAME/);
await crossed.close();
console.log('PASS opening blocks input, honors cancellation, applies latest size and masks a stale initial frame');

const bar = await fixture('human');
assert.ok(bar.writes[0].includes('\x1b[?1007l'));
const bottom = async () => (await bar.text()).split('\n').at(-1).trim();
assert.equal(await bottom(), 'AGENT Viewer Agent   Ctrl+] c Copy  t Take over');
bar.send('\x1d');
assert.match(await bottom(), /t Take over  d Detach  c Copy  u History  p Private/);
bar.send('t');
assert.equal(await bottom(), 'YOU   Ctrl+] c Copy  g Hand off');
bar.setControl(control('human', 3, randomUUID()));
assert.equal(await bottom(), 'HUMAN   Ctrl+] c Copy  t Take over');
bar.setControl(control('human', 4, randomUUID(), { disconnected: true }));
assert.equal(await bottom(), 'HUMAN OFFLINE   Ctrl+] c Copy  t Take over');
bar.setControl(control('agent', 5, null, { agent: 'antigravity' }));
for (const cols of [117, 80, 40, 32, 24, 20]) {
  bar.tty.resize(cols, 9);
  bar.output.columns = cols;
  bar.output.emit('resize');
  const line = await bottom();
  assert.ok(line.startsWith('AGENT antigravity'), line);
  assert.ok(line.length <= cols);
  if (cols > 40) assert.equal(line, 'AGENT antigravity   Ctrl+] c Copy  t Take over');
  if (cols === 40) assert.equal(line, 'AGENT antigravity   Ctrl+] t Take over');
  if (cols === 32) assert.equal(line, 'AGENT antigravity   Ctrl+] t');
  if (cols <= 24) assert.equal(line, 'AGENT antigravity');
}
bar.setControl(control('agent', 6, null, { agent: 'Code Agent\x1b]0;\x07' + '界'.repeat(50) }));
assert.match(await bottom(), /^AGENT Code Agent.*~$/);
assert.equal(bar.typed(), '');
assert.ok(!bar.writes.join('').includes('\x1b[?1007h'));
await bar.close();
assert.ok(bar.writes.join('').includes('\x1b[?1049l\x1b[?1007h'));
console.log('PASS concise status, multi-word names, narrow terminals and distinct human views');

const watch = await fixture('observer');
assert.match(await watch.text(), /READ ONLY  AGENT Viewer Agent   Ctrl\+\] c Copy  u History/);
assert.ok(watch.titles.some(title => title.includes(`S:${session.slice(0, 8)} V:${watch.viewId.slice(0, 8)}`)));
assert.ok((await watch.text()).includes('中文e\u0301'));
assert.equal(watch.tty.buffer.active.getLine(7).getCell(0).getFgColor(), 1);
assert.ok(watch.titles.every(title => !title.includes('NEVER_SHOW_IN_TITLE') && !title.includes('Viewer Agent')));
watch.send('\x1dt\x1dg\x1dp\x1b[I\x1b[Oabc\r\x1dc');
assert.match(await watch.text(), /Copy \| 0 lines back/);
watch.send('\x1b[5~');
assert.match(await watch.text(), /LINE_4\n/);
watch.output.columns = 76;
watch.output.emit('resize');
watch.send('\x1b[6~\x1dl');
assert.ok((await watch.text()).includes('中文e\u0301'));
assert.deepEqual(watch.calls.map(call => call.method), ['attach', 'view-ready', 'snapshot']);
console.log('PASS ANSI rendering, Unicode, status identity, local copy/history and observer isolation');

let resolveHistory;
watch.client.snapshot = () => new Promise(resolve => { resolveHistory = resolve; });
watch.send('\x1du');
watch.setControl(control('human', 2, randomUUID(), { private: true }));
resolveHistory({ history: ['STALE_HISTORY'], grid: initial.grid });
watch.render(initial);
const masked = await watch.text();
assert.match(masked, /READ ONLY  PRIVATE   Ctrl\+\] d Detach/);
assert.doesNotMatch(masked, /LINE_|中文|STALE_HISTORY/);
watch.setControl(control('available', 3));
assert.doesNotMatch(await watch.text(), /LINE_|中文/);
watch.render(initial);
assert.match(await watch.text(), /LINE_17/);
watch.client.emit('closed');
assert.match(await watch.close(), /Disconnected.*unknown/);
assert.ok(watch.writes.join('').includes('\x1b[?1049l\x1b[?1007h'));
console.log('PASS private boundary clears live and pending history, full restoration and IPC disconnection');

const tui = await output('\x1b[?1049h\x1b[2J\x1b[H\x1b[?1h\x1b[?1002h\x1b[?1006h\x1b[?2004h\x1b[?25lTUI');
assert.equal(autoTakeover('1'), true);
assert.equal(autoTakeover('0'), false);
assert.throws(() => autoTakeover('typo'), { code: 'INVALID_TAKEOVER' });
const previousPreference = process.env.VTB_AUTO_TAKEOVER;
process.env.VTB_AUTO_TAKEOVER = '0';
const guarded = await fixture('human', tui);
if (previousPreference === undefined) delete process.env.VTB_AUTO_TAKEOVER;
else process.env.VTB_AUTO_TAKEOVER = previousPreference;
assert.equal(guarded.calls[0].params.autoTakeover, false);
assert.match(await guarded.text(), /Ctrl\+\] c Copy  t Take over first/);
guarded.send('x\x03\x1b[A\x1b[<64;4;3M\x1b[<65;4;3M\x1b[<0;4;3M');
guarded.send('\x1b[200~paste\x1dt\x1b[201~\x1dp');
assert.match(await guarded.text(), /Nothing sent/);
assert.deepEqual(guarded.calls.map(c => c.method), ['attach', 'view-ready']);
guarded.send('\x1b[200~interrupted');
guarded.setControl(control('available', 2));
guarded.send('again\x1b[201~');
guarded.send('idle');
assert.equal(guarded.typed(), 'idle');
guarded.setControl(control('agent', 3));
guarded.send('held');
guarded.send('\x1dt');
assert.match(await guarded.text(), /YOU   Ctrl\+\] c Copy  g Hand off/);
guarded.send('after');
assert.equal(guarded.typed(), 'idleafter');
guarded.send('\x1dg');
assert.match(await guarded.text(), /AVAILABLE/);
await guarded.close();
console.log('PASS opt-out blocks wheel, mouse, arrow, interrupt, paste and private input during a lease only');

const active = await fixture('control', tui, ['read', 'attach', 'human-input', 'private-input', 'resize']);
assert.match(await active.text(), /TUI/);
assert.equal(active.tty.modes.applicationCursorKeysMode, true);
assert.equal(active.tty.modes.mouseTrackingMode, 'drag');
assert.equal(active.tty.modes.bracketedPasteMode, true);
active.send('\x1b[');
active.send('I\x1b[O\x1b[12;6R\x1b[?1;2c\x1b[<35;4;4M\x1b[<0;8;9M');
assert.equal(active.typed(), '');
active.send('\x1b[<0;8;');
active.send('3M\x1b[<0;8;3m');
active.send('\x1b[20');
await delay(60);
active.send('0~x\x1dd\x1dg\x1b[I中文\x1b[2');
active.send('01~\x1d\x1d\t\r\x03\x1b[B\x1bOA\x1b');
await delay(60);
assert.equal(active.typed(), '\x1b[<0;8;3M\x1b[<0;8;3m\x1b[200~x\x1dd\x1dg\x1b[I中文\x1b[201~\x1d\t\r\x03\x1b[B\x1bOA\x1b');
active.send('\x1bO');
await delay(60);
active.send('A');
assert.equal(active.calls.filter(call => call.method === 'human-input').at(-1).params.text, '\x1bOA');
active.send('\x1dc');
assert.match(await active.text(), /Copy \|/);
assert.equal(active.tty.modes.mouseTrackingMode, 'none');
const prior = active.typed();
active.send('\x1b[<0;8;3M\x1dl');
await active.text();
assert.equal(active.typed(), prior);
assert.equal(active.tty.modes.mouseTrackingMode, 'drag');
console.log('PASS TUI key modes, deliberate mouse targeting, focus reports, literal prefix and split bracketed paste');

active.send('\x1dt');
assert.match(await active.text(), /YOU   Ctrl\+\] c Copy  g Hand off/);
active.send('\x1dg');
assert.match(await active.text(), /AVAILABLE   Ctrl\+\] c Copy  t Take over/);
assert.equal(active.typed(), prior);
active.send('\x1dpSHOULD_NOT_BE_SUBMITTED');
assert.match(await active.text(), /PRIVATE YOU   Ctrl\+\] P End private/);
assert.equal(active.typed(), prior);
active.render(tui);
assert.match(await active.text(), /TUI/);
active.send('X');
assert.equal(active.calls.at(-1).params.private, true);
active.send('\x1b[200~withheld');
active.setControl(control('available', 6));
active.send('\x1dg\x1b[201~');
assert.equal(active.typed(), prior + 'X');
active.send('\x1dp');
await active.text();
active.send('\x1dP');
assert.match(await active.text(), /YOU   Ctrl\+\] c Copy  g Hand off/);
assert.doesNotMatch(await active.text(), /TUI/);
active.setControl(control('agent', 9, null, { expiresAt: new Date(0).toISOString() }));
active.setControl(control('available', 10));
assert.match(await active.text(), /Agent lease expired/);
active.event('lost', { info: { exit: null } });
assert.match(await active.text(), /PTY lost. Outcome unknown/);
await active.close();
console.log('PASS explicit human takeover and unchanged handoff, private operator, expiry and unknown outcome');

const interruptedPaste = await fixture('human', tui);
interruptedPaste.send('\x1b[20');
interruptedPaste.setControl(control('human', 2, randomUUID()));
interruptedPaste.send('0~SECRET');
interruptedPaste.setControl(control('available', 3));
interruptedPaste.send('\x1dd\x1b[201~');
assert.equal(interruptedPaste.typed(), '');
assert.match(await interruptedPaste.text(), /Input mode changed during paste/);
interruptedPaste.send('\x1b[<0;');
interruptedPaste.setControl(control('agent', 4));
interruptedPaste.send('8;3M');
interruptedPaste.send('NEW');
assert.equal(interruptedPaste.typed(), 'NEW');
await interruptedPaste.close();
console.log('PASS incomplete paste and mouse framing never turn into keys across ownership changes');

// Wheel events stay local even during handoff. Preserve genuine arrow keys,
// ordinary TUI clicks, dragging and the user's local copy/history controls.
const wheel = await fixture('human', tui);
for (const owner of [control('agent', 1), control('available', 2), control('human', 3, wheel.viewId),
  control('human', 4, randomUUID()), control('agent', 5)]) {
  wheel.setControl(owner);
  for (const button of [64, 65, 66, 67, 68, 73, 82, 95]) {
    wheel.send('\x1b[<' + button + ';5;');
    wheel.send('3M\x1b[<' + button + ';5;3m');
  }
  assert.equal(wheel.typed(), '');
}
wheel.send('\x1b[A\x1b[B\x1bOA\x1bOB\x1b[<0;5;3M\x1b[<32;6;3M\x1b[<0;6;3m');
assert.equal(wheel.typed(), '\x1b[A\x1b[B\x1bOA\x1bOB\x1b[<0;5;3M\x1b[<32;6;3M\x1b[<0;6;3m');
await wheel.close();
console.log('PASS wheel suppression across owners, modified and split reports, arrows, clicks and drag');

const plain = await fixture('human', initial, ['read', 'attach', 'human-input']);
plain.send('\x1dpSHOULD_NOT_BE_SUBMITTED');
plain.send('NOT_CONFIRMED');
assert.equal(plain.typed(), '');
assert.match(await plain.text(), /Private input unconfirmed/);
plain.send('\x1dP');
plain.send('\x1b[200~insert\x1dt\x1b[201~');
assert.equal(plain.typed(), 'insert\x1dt');
plain.event('exit', { info: { exit: { exitCode: 17 } } });
assert.match(await plain.text(), /Exited \(17\)/);
await plain.close();
shared.dispose();
console.log('PASS denied private request holds input, unwrapped paste preserves data and exit differs from loss');

const terminal = new TerminalSession({ program: 'fixture' });
terminal.pty = { async resize() {} };
const human = role => ({ access: { role, principalId: randomUUID(), sessions: '*', views: '*',
  permissions: rolePermissions[role] }, limits: { activeViews: 8, retainedViews: 8 }, notify() {} });
const observer = human('observer');
const primary = human('human');
const next = human('human');
try {
  const a = await attachViewer(primary, terminal, { cols: 100, rows: 25 });
  const b = await attachViewer(observer, terminal, { cols: 51, rows: 10 });
  const c = await attachViewer(next, terminal, { cols: 90, rows: 21 });
  assert.equal(a.primary, true);
  assert.equal(b.primary || c.primary, false);
  await assert.rejects(resizeViewer(observer.viewer, { cols: 61, rows: 8 }), { code: 'FORBIDDEN' });
  assert.deepEqual(terminal.info().size, { cols: 100, rows: 25 });
  closeView(a.viewId);
  await terminal.pending;
  const list = listViews(primary, terminal);
  assert.equal(list.views.find(v => v.viewId === c.viewId).primary, true);
  assert.equal(list.views.find(v => v.viewId === b.viewId).readOnly, true);
  assert.deepEqual(terminal.info().size, { cols: 90, rows: 21 });
  closeView(c.viewId);
  assert.equal(listViews(observer, terminal).views.some(v => v.primary), false);
  assert.equal(terminal.status, 'running');
} finally {
  endViews(terminal, { forget: true });
  terminal.dispose();
}
console.log('PASS primary size succession excludes observers, viewer closure retains the logical session');

const incomplete = new TerminalSession({ program: 'incomplete-attach' });
const startedResize = deferred();
const releaseResize = deferred();
incomplete.pty = { async resize() { startedResize.resolve(); await releaseResize.promise; } };
const waiting = human('human');
try {
  incomplete.acquire('Agent', agent);
  const initialControl = incomplete.control;
  const attaching = attachViewer(waiting, incomplete, { viewerPid: 1, cols: 80, rows: 20 });
  const rejected = assert.rejects(attaching, { code: 'DISCONNECTED' });
  await startedResize.promise;
  const view = waiting.viewer;
  await assert.rejects(viewerReady(view), { code: 'VIEW_NOT_READY' });
  assert.equal(listViews(waiting, incomplete).views[0].state, 'opening');
  const closed = closeView(view.viewId);
  assert.equal(closed.state, 'failed');
  assert.equal(closed.reason, 'VIEW_CLOSED');
  await Promise.race([rejected, delay(250).then(() => assert.fail('Closed attach did not settle'))]);
  assert.equal(waiting.viewer, null);
  assert.equal(incomplete.control, initialControl);
  releaseResize.resolve();
  await incomplete.pending;
  await tick();
  assert.equal(incomplete.listenerCount('frame'), 0);
  assert.equal(listViews(waiting, incomplete).viewerCount, 0);
} finally {
  releaseResize.resolve();
  endViews(incomplete, { forget: true });
  incomplete.dispose();
}

const restricted = new TerminalSession({ program: 'restricted-attach' });
restricted.pty = { async resize() {} };
const privateWriter = human('human');
const deniedViewer = human('observer');
try {
  const result = await attachViewer(privateWriter, restricted, { cols: 100, rows: 30 });
  await restricted.privacy(privateWriter, result.viewId, true, () => {});
  await assert.rejects(attachViewer(deniedViewer, restricted, { cols: 100, rows: 30 }), { code: 'PRIVATE_SESSION' });
  assert.equal(deniedViewer.viewer, null);
  const failed = listViews(deniedViewer, restricted).views.find(view => view.ownerId === deniedViewer.access.principalId);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.reason, 'PRIVATE_SESSION');
  assert.equal(restricted.control.viewId, result.viewId);
  assert.equal(restricted.control.disconnected, false);

  // A failed operator recovery never replaces the offline private writer.
  closeView(result.viewId);
  const offline = restricted.control;
  const operator = human('control');
  restricted.pty.resize = async () => { throw new Error('synthetic resize failure'); };
  await assert.rejects(attachViewer(operator, restricted, { cols: 80, rows: 20 }), /synthetic resize failure/);
  assert.equal(restricted.control, offline);
  assert.equal(operator.viewer, null);
  assert.equal(restricted.listenerCount('frame'), 0);
  restricted.pty.resize = async () => {};
  const original = human('human');
  original.access.principalId = privateWriter.access.principalId;
  const restored = await attachViewer(original, restricted, { cols: 100, rows: 30 });
  assert.equal(restored.frame.control.viewId, restored.viewId);
  assert.equal(restored.frame.control.disconnected, false);
  assert.equal(restored.frame.control.principalId, privateWriter.access.principalId);
} finally {
  endViews(restricted, { forget: true });
  restricted.dispose();
}
console.log('PASS incomplete attach cannot acknowledge readiness, closes promptly and preserves failed reason and ownership');

const changed = new TerminalSession({ program: 'changing-privacy' });
changed.pty = { async resize() {} };
const writer = human('human');
const waitingObserver = human('observer');
let frames = 0;
waitingObserver.notify = (_, event) => { if (event === 'frame') frames++; };
const releaseFrame = deferred();
try {
  const { viewId } = await attachViewer(writer, changed, { cols: 100, rows: 30 });
  const currentFrame = changed.currentFrame.bind(changed);
  changed.currentFrame = async () => { await releaseFrame.promise; return currentFrame(); };
  const waitingAttach = attachViewer(waitingObserver, changed, { cols: 100, rows: 30 });
  const rejected = assert.rejects(waitingAttach, { code: 'PRIVATE_SESSION' });
  await changed.privacy(writer, viewId, true, () => {});
  changed.emit('frame', changed.frame());
  assert.equal(frames, 0);
  releaseFrame.resolve();
  await rejected;
  assert.equal(waitingObserver.viewer, null);
  assert.equal(changed.control.viewId, viewId);
} finally {
  releaseFrame.resolve();
  endViews(changed, { forget: true });
  changed.dispose();
}
console.log('PASS failed operator recovery preserves the original private owner and new privacy invalidates a pending attach');

const fastExit = new TerminalSession({ program: 'fast-exit-attach' });
const lateObserver = human('observer');
fastExit.currentFrame = async () => {
  const stale = fastExit.frame();
  fastExit.status = 'exited';
  fastExit.exit = { exitCode: 17 };
  fastExit.emit('exit', fastExit.info());
  return stale;
};
try {
  const attached = await attachViewer(lateObserver, fastExit, { cols: 100, rows: 30 });
  assert.equal(attached.frame.status, 'exited');
  assert.equal(attached.frame.exit.exitCode, 17);
} finally {
  endViews(fastExit, { forget: true });
  fastExit.dispose();
}
console.log('PASS a session exit overtaking initial frame preparation is reflected in the attached frame');

// Test holdOnExit policy matrix, fast-exit-before-attach, and held-view FIFO cap.
{
  const mkContext = (role, activeViews = 8) => {
    const events = [];
    return {
      access: { role, principalId: randomUUID(), sessions: '*', views: '*', permissions: rolePermissions[role] },
      limits: { activeViews, retainedViews: activeViews },
      events,
      notify(_, event, data) { events.push({ event, ...data }); },
    };
  };
  const openStub = async (ctx, sess, opts = {}) => {
    let launched;
    const opening = openView(ctx, sess, opts, view => { launched = view; });
    await tick();
    const viewerCtx = mkContext(launched.readOnly ? 'observer' : 'control', ctx.limits.activeViews);
    const attached = await attachViewer(viewerCtx, sess, { viewId: launched.viewId, viewerPid: process.pid, cols: 90, rows: 24 });
    // Clear windowId so viewerReady does not spawn powershell on Windows.
    delete launched.windowId;
    await viewerReady(launched);
    const opened = await opening;
    return { opened, attached, viewerCtx, view: launched };
  };

  // 1. shouldHoldOnExit policy matrix
  const policyAlways = new TerminalSession({ program: 'p', holdOnExit: 'always' });
  policyAlways.status = 'exited';
  policyAlways.exit = { exitCode: 0 };
  assert.equal(policyAlways.shouldHoldOnExit(), true);
  policyAlways.dispose();

  const policyOnError = new TerminalSession({ program: 'p', holdOnExit: 'onError' });
  policyOnError.status = 'exited';
  policyOnError.exit = { exitCode: 0 };
  assert.equal(policyOnError.shouldHoldOnExit(), false);
  policyOnError.exit = { exitCode: 2 };
  assert.equal(policyOnError.shouldHoldOnExit(), true);
  policyOnError.exit = { exitCode: 0, signal: 9 };
  assert.equal(policyOnError.shouldHoldOnExit(), true);
  policyOnError.status = 'lost';
  policyOnError.exit = null;
  assert.equal(policyOnError.shouldHoldOnExit(), true);
  policyOnError.dispose();

  const policyNever = new TerminalSession({ program: 'p' });
  policyNever.status = 'exited';
  policyNever.exit = { exitCode: 1 };
  assert.equal(policyNever.shouldHoldOnExit(), false);
  policyNever.dispose();

  // 2. holdOnExit: 'always' keeps window view attached on exitCode 0; closing view keeps session readable
  const alwaysSess = new TerminalSession({ program: 'always', holdOnExit: 'always' });
  alwaysSess.pty = { async resize() {} };
  const adminCtx = mkContext('control');
  try {
    alwaysSess.enqueueOutput('ALWAYS_FINAL_OUTPUT\r\n');
    await alwaysSess.pending;
    const { opened, viewerCtx } = await openStub(adminCtx, alwaysSess);
    assert.equal(opened.kind, 'window');
    assert.equal(opened.state, 'attached');
    alwaysSess.status = 'exited';
    alwaysSess.exit = { exitCode: 0 };
    endViews(alwaysSess, { keepManual: true, keepAll: alwaysSess.shouldHoldOnExit() });
    const after = listViews(adminCtx, alwaysSess);
    assert.equal(after.viewerCount, 1);
    assert.equal(after.views[0].state, 'attached');
    assert.equal(alwaysSess.status, 'exited');
    closeView(opened.viewId);
    assert.equal(viewerCtx.viewer, null);
    assert.equal(listViews(adminCtx, alwaysSess).viewerCount, 0);
    const snap = await alwaysSess.snapshot();
    assert.equal(snap.status, 'exited');
    assert.ok(snap.lines.join('\n').includes('ALWAYS_FINAL_OUTPUT'));
  } finally {
    endViews(alwaysSess, { forget: true });
    alwaysSess.dispose();
  }

  // 3. holdOnExit: 'onError' disconnects window on exit 0, holds on nonzero and lost
  for (const scenario of [
    { name: 'zero', status: 'exited', exit: { exitCode: 0 }, expected: 'disconnected' },
    { name: 'nonzero', status: 'exited', exit: { exitCode: 1 }, expected: 'attached' },
    { name: 'lost', status: 'lost', exit: null, expected: 'attached' },
  ]) {
    const s = new TerminalSession({ program: 'err-' + scenario.name, holdOnExit: 'onError' });
    s.pty = { async resize() {} };
    try {
      const { opened } = await openStub(adminCtx, s);
      s.status = scenario.status;
      s.exit = scenario.exit;
      endViews(s, { keepManual: true, keepAll: s.shouldHoldOnExit() });
      const [v] = listViews(adminCtx, s).views;
      assert.equal(v.state, scenario.expected, scenario.name);
      if (scenario.expected === 'disconnected') assert.equal(v.reason, 'SESSION_EXITED');
      assert.equal(v.viewId, opened.viewId);
    } finally {
      endViews(s, { forget: true });
      s.dispose();
    }
  }

  // 4. Fast-exit-before-attach race: openView succeeds on exited holdOnExit session (and mid-closing),
  // delivering final output + readOnly view; refused on holdOnExit: 'never' or onError exit 0.
  const fastAlways = new TerminalSession({ program: 'fast-always', holdOnExit: 'always' });
  const fastNever = new TerminalSession({ program: 'fast-never', holdOnExit: 'never' });
  const fastZeroErr = new TerminalSession({ program: 'fast-zero-err', holdOnExit: 'onError' });
  const fastLostErr = new TerminalSession({ program: 'fast-lost-err', holdOnExit: 'onError' });
  const fastClosing = new TerminalSession({ program: 'fast-closing', holdOnExit: 'always' });
  try {
    fastAlways.enqueueOutput('FAST_EXIT_VISIBLE\r\n');
    await fastAlways.pending;
    fastAlways.status = 'exited';
    fastAlways.exit = { exitCode: 0 };
    const res = await openStub(adminCtx, fastAlways);
    assert.equal(res.opened.state, 'attached');
    assert.equal(res.opened.readOnly, true);
    assert.equal(res.attached.frame.status, 'exited');
    assert.equal(res.attached.frame.exit.exitCode, 0);
    assert.ok(res.attached.frame.rows.join('\n').includes('FAST_EXIT_VISIBLE'));

    fastNever.status = 'exited';
    fastNever.exit = { exitCode: 0 };
    await assert.rejects(openView(adminCtx, fastNever, {}, () => {}), { code: 'SESSION_EXITED' });

    fastZeroErr.status = 'exited';
    fastZeroErr.exit = { exitCode: 0 };
    await assert.rejects(openView(adminCtx, fastZeroErr, {}, () => {}), { code: 'SESSION_EXITED' });

    fastLostErr.status = 'lost';
    fastLostErr.exit = null;
    const lostRes = await openStub(adminCtx, fastLostErr);
    assert.equal(lostRes.opened.state, 'attached');
    assert.equal(lostRes.opened.readOnly, true);
    assert.equal(lostRes.attached.frame.status, 'lost');

    // Mid-flush closing state settles to exited before openView decides
    fastClosing.ended = true;
    fastClosing.status = 'closing';
    let launchedClosing;
    const closingPromise = openView(adminCtx, fastClosing, {}, view => { launchedClosing = view; });
    await tick();
    assert.equal(launchedClosing, undefined);
    fastClosing.status = 'exited';
    fastClosing.exit = { exitCode: 0 };
    fastClosing.emit('end');
    await tick();
    assert.ok(launchedClosing && launchedClosing.readOnly);
    const closingViewer = mkContext('observer');
    await attachViewer(closingViewer, fastClosing, { viewId: launchedClosing.viewId, viewerPid: process.pid, cols: 80, rows: 24 });
    delete launchedClosing.windowId;
    await viewerReady(launchedClosing);
    assert.equal((await closingPromise).state, 'attached');
  } finally {
    for (const s of [fastAlways, fastNever, fastZeroErr, fastLostErr, fastClosing]) {
      endViews(s, { forget: true });
      s.dispose();
    }
  }

  // 5. Held Exited Views FIFO eviction cap prevents starving live sessions
  const capAdmin = mkContext('control', 2);
  const h1 = new TerminalSession({ program: 'h1', holdOnExit: 'always' });
  const h2 = new TerminalSession({ program: 'h2', holdOnExit: 'always' });
  const h3 = new TerminalSession({ program: 'h3', holdOnExit: 'always' });
  const live = new TerminalSession({ program: 'live' });
  live.pty = { async resize() {} };
  try {
    for (const s of [h1, h2, h3]) {
      s.enqueueOutput('OUT_' + s.program + '\r\n');
      await s.pending;
      s.status = 'exited';
      s.exit = { exitCode: 0 };
    }
    const r1 = await openStub(capAdmin, h1);
    const r2 = await openStub(capAdmin, h2);
    assert.equal(listViews(capAdmin, h1).viewerCount, 1);
    assert.equal(listViews(capAdmin, h2).viewerCount, 1);
    // 3rd held exited view evicts oldest (h1) via FIFO
    const r3 = await openStub(capAdmin, h3);
    assert.equal(listViews(capAdmin, h1).viewerCount, 0);
    assert.equal(listViews(capAdmin, h1).views[0].reason, 'HELD_VIEW_LIMIT');
    assert.ok(r1.viewerCtx.events.some(e => e.event === 'detach'));
    assert.equal(listViews(capAdmin, h2).viewerCount, 1);
    assert.equal(listViews(capAdmin, h3).viewerCount, 1);
    // Evicted session remains snapshottable
    assert.ok((await h1.snapshot()).lines.join('\n').includes('OUT_h1'));
    // Opening a live view evicts oldest remaining held view (h2) instead of throwing VIEW_LIMIT
    const liveRes = await openStub(capAdmin, live);
    assert.equal(liveRes.opened.state, 'attached');
    assert.equal(listViews(capAdmin, h2).viewerCount, 0);
    assert.equal(listViews(capAdmin, h2).views[0].reason, 'HELD_VIEW_LIMIT');
    assert.ok(r2.viewerCtx.events.some(e => e.event === 'detach'));
    assert.equal(listViews(capAdmin, h3).viewerCount, 1);
    assert.equal(listViews(capAdmin, live).viewerCount, 1);
    assert.ok(r3.opened.state === 'attached');
  } finally {
    for (const s of [h1, h2, h3, live]) {
      endViews(s, { forget: true });
      s.dispose();
    }
  }
  console.log('PASS holdOnExit policies, fast-exit-before-attach, and held exited view FIFO eviction cap');
}
