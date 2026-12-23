// Exercise the real attach state machine with controlled protocol events and
// a second xterm to inspect the exact ANSI output. No broker or desktop.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import xterm from '@xterm/headless';
import { attachTerminal } from '../src/attach.js';
import { ScreenState } from '../src/screen.js';
import { rolePermissions } from '../src/protocol.js';
import { TerminalSession } from '../src/session.js';
import { attachViewer, closeView, endViews, listViews, resizeViewer } from '../src/views.js';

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

async function fixture(role, source = initial, permissions = rolePermissions[role]) {
  const viewId = randomUUID();
  const tty = new xterm.Terminal({ cols: 110, rows: 9, allowProposedApi: true });
  const calls = [];
  const titles = [];
  tty.onTitleChange(title => titles.push(title));
  const input = Object.assign(new EventEmitter(), {
    isTTY: true, isRaw: false, setRawMode(value) { this.isRaw = value; }, setEncoding() {}, resume() {}, pause() {},
  });
  const output = Object.assign(new EventEmitter(), {
    isTTY: true, columns: tty.cols, rows: tty.rows, write(data) { tty.write(data); },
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
      if (method === 'attach') return { frame: frame(source), viewId };
      if (method === 'view-ready') return { state: 'attached' };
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
  return { client, tty, output, calls, setControl, titles, text, send, event, viewId,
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

const watch = await fixture('observer');
assert.match(await watch.text(), /Read only \| Control: Agent \(Viewer Agent\)/);
assert.ok((await watch.text()).includes(`S:${session.slice(0, 8)} V:${watch.viewId.slice(0, 8)}`));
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
assert.match(masked, /observation suspended/);
assert.doesNotMatch(masked, /LINE_|中文|STALE_HISTORY/);
watch.setControl(control('available', 3));
assert.doesNotMatch(await watch.text(), /LINE_|中文/);
watch.render(initial);
assert.match(await watch.text(), /LINE_17/);
watch.client.emit('closed');
assert.match(await watch.close(), /Disconnected.*unknown/);
console.log('PASS private boundary clears live and pending history, full restoration and IPC disconnection');

const tui = await output('\x1b[?1049h\x1b[2J\x1b[H\x1b[?1h\x1b[?1002h\x1b[?1006h\x1b[?2004h\x1b[?25lTUI');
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
active.send('0~x\x1dd\x1dg\x1b[I中文\x1b[2');
active.send('01~\x1d\x1d\t\r\x03\x1b[B\x1bOA\x1b');
await delay(60);
assert.equal(active.typed(), '\x1b[<0;8;3M\x1b[<0;8;3m\x1b[200~x\x1dd\x1dg\x1b[I中文\x1b[201~\x1d\t\r\x03\x1b[B\x1bOA\x1b');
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
assert.match(await active.text(), /Control: Human \(Operator\)/);
active.send('\x1dg');
assert.match(await active.text(), /Current input handed off/);
assert.equal(active.typed(), prior);
active.send('\x1dpSHOULD_NOT_BE_SUBMITTED');
assert.match(await active.text(), /Private input active/);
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
assert.match(await active.text(), /Private mode ended/);
assert.doesNotMatch(await active.text(), /TUI/);
active.setControl(control('agent', 9, null, { expiresAt: new Date(0).toISOString() }));
active.setControl(control('available', 10));
assert.match(await active.text(), /Agent lease expired/);
active.event('lost', { info: { exit: null } });
assert.match(await active.text(), /PTY lost. Outcome unknown/);
await active.close();
console.log('PASS explicit human takeover and unchanged handoff, private operator, expiry and unknown outcome');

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
