#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { attachTerminal, fit } from './attach.js';
import { BridgeError, requireValue } from './errors.js';
import { connectBridge } from './ipc.js';
import { protocol } from './protocol.js';
import { styledLine } from './screen.js';
import { autoTakeover, viewerInput } from './viewer-input.js';

const defaultInput = process.stdin;
const defaultOutput = process.stdout;
const reset = '\x1b[0m';
const bar = '\x1b[1;38;5;117;48;5;235m';
const selected = '\x1b[1;38;5;232;48;5;117m';
const muted = '\x1b[38;5;246m';

function field(text, width) {
  const cell = fit(text, width);
  return cell.text + ' '.repeat(Math.max(0, width - cell.columns));
}

function localTime(at) {
  const d = new Date(at);
  const pad = n => String(n).padStart(2, '0');
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function owner({ control }) {
  if (control.owner === 'human' && control.disconnected) return 'Human offline';
  return control.owner === 'agent' ? control.agent : control.owner === 'human' ? 'Human' : 'Available';
}

export function layout({ items, index, frame, details, footer, message, query,
  width = defaultOutput.columns || 80, height = defaultOutput.rows || 24 }) {
  width = Math.max(1, width);
  height = Math.max(1, height);
  const body = Math.max(0, height - (message ? 2 : 1));
  const row = items[index];
  const label = text => fit(' ' + text, width).text;
  const rows = [bar + field(' VTB   |   Protocol ' + protocol + '   |   ' + items.length + (items.length === 1 ? ' session' : ' sessions') +
    (query ? '   / ' + query : ''), width)];
  const inner = Math.max(1, width - 2);
  const table = (name, creator, time, controller, status) => {
    if (width >= 69) {
      const size = Math.max(10, Math.min(34, width - 59));
      return fit(field(name, size) + '  ' + field(creator, 15) + '  ' + time + '  ' +
        field(controller, 14) + '  ' + status, inner).text;
    }
    const statusWidth = 7;
    if (width >= 54) {
      const creatorWidth = 10;
      const controlWidth = 12;
      const nameWidth = Math.max(6, inner - creatorWidth - controlWidth - statusWidth - 6);
      return fit(field(name, nameWidth) + '  ' + field(creator, creatorWidth) + '  ' +
        field(controller, controlWidth) + '  ' + status, inner).text;
    }
    if (width >= 34) {
      const controlWidth = 10;
      const nameWidth = Math.max(6, inner - controlWidth - statusWidth - 4);
      return fit(field(name, nameWidth) + '  ' + field(controller, controlWidth) + '  ' + status, inner).text;
    }
    const nameWidth = Math.max(1, inner - statusWidth - 2);
    if (inner <= statusWidth + 2) return fit(status, inner).text;
    return fit(field(name, nameWidth) + '  ' + status, inner).text;
  };
  rows.push(muted + '  ' + table('Session', 'Created by', 'Created at ', 'Control', 'Status'));
  const maxList = details && height < 12 ? 1 : Math.floor((height - 4) / 2);
  const capacity = Math.max(1, Math.min(items.length, Math.max(1, maxList)));
  const first = Math.max(0, Math.min(index - Math.floor(capacity / 2), items.length - capacity));
  for (const item of items.slice(first, first + capacity)) {
    const line = table(item.name, item.createdBy?.displayName ?? 'Unknown', localTime(item.createdAt),
      owner(item), item.status);
    rows.push((item === row ? selected + '> ' : '  ') + line);
  }
  if (!row) rows.push(label(query ? 'No matches' : 'No sessions'));
  else if (body - rows.length >= 2) {
    rows.push(bar + field(details ? ' Details' : ' Preview   |   Read only   |   ' + row.name, width));
    const room = Math.max(0, body - rows.length);
    if (details) {
      const infoLines = ['Session  ' + row.id, 'Program  ' + row.program + '  PID ' + row.pid,
        'Created  ' + localTime(row.createdAt) + '  ' + (row.createdBy?.displayName ?? 'Unknown'),
        'Control  ' + owner(row) + '  |  ' + row.status + '  |  ' + row.viewerCount + ' views',
        'Size     ' + row.size.cols + ' x ' + row.size.rows +
          (row.captureOutput === undefined ? '' : '  |  Capture ' + (row.captureOutput ? 'on' : 'off'))];
      rows.push(...infoLines.slice(0, room).map(label));
    } else if (row.private) rows.push(label('Private session'));
    else if (frame?.id === row.id) {
      const start = Math.max(0, Math.min(frame.grid.length - room, frame.cursor.row + 1 - room));
      for (const line of frame.grid.slice(start, start + room)) rows.push(styledLine(line, width));
    }
  }
  rows.length = body;
  if (message && height > 1) rows.push('\x1b[1;38;5;222m' + label(message));
  const controls = width > footer.length ? footer : footer.replaceAll('   ', ' ').replace('Up/Down ', '');
  rows.push(bar + field(' ' + (width > controls.length ? controls : 'Q Quit   ' + controls.replace(' Q Quit', '')), width));
  return rows;
}

// A preview uses the screen feed, never a viewer, resize or input lease.
export function applyFrame(previous, next) {
  if (!next.incremental) return next;
  if (previous?.id !== next.id || previous.revision !== next.baseRevision) return null;
  const grid = previous.grid.slice(next.scrollUp ?? 0, (next.scrollUp ?? 0) + next.size.rows);
  for (const change of next.changes) grid[change.row] = change.cells;
  return { ...next, grid };
}

function backoffKey(id, row, lastRevision) {
  return [id, row?.revision ?? lastRevision ?? '', row?.control?.generation ?? '', row?.status ?? ''].join(':');
}

export async function browse(client, state, {
  input = defaultInput,
  output = defaultOutput,
  now = () => Date.now(),
  baseBackoffMs = 2000,
  maxBackoffMs = 30000,
  openDedupMs = 3000,
  pollMs = 1000,
  platform = process.platform,
} = {}) {
  const { access, capabilities } = client.hello;
  const can = permission => access.permissions.includes(permission);
  const manage = access.role === 'control';
  const canOpen = manage && can('open') && !client.sshHost && platform === 'win32';
  const canForget = manage && can('forget');
  const footer = ['Up/Down', can('attach') && (can('human-input') ? 'Enter Attach   V Watch' : 'Enter Watch'),
    manage && can('create') && 'N New', canOpen && 'O Open', 'D Details', '/ Find',
    manage && can('close') && 'K Kill', canForget && 'F Forget', 'Q Quit'].filter(Boolean).join('   ');
  let all = [], items = [], index = 0, previous = [];
  let frame, subscription, pending, prompt, refreshTimer, paintTimer, previewTask;
  let message = state.message || '', details = false, busy = false, stopped = false;
  const subscribeBackoff = new Map();
  const lastRevisions = new Map();
  const openRequests = new Map();
  let finish;
  const done = new Promise(resolve => { finish = action => { stopped = true; resolve(action); }; });
  const current = () => items[index];

  function draw() {
    if (stopped) return;
    clearTimeout(paintTimer);
    paintTimer = null;
    const hint = prompt ? prompt.label + prompt.text : message;
    const rows = layout({
      items, index, frame, details, footer, message: hint, query: state.query,
      width: output.columns, height: output.rows,
    });
    let out = '';
    for (let i = 0; i < rows.length; i++) {
      if (previous[i] !== rows[i]) out += '\x1b[' + (i + 1) + ';1H' + reset + '\x1b[2K' + (rows[i] ?? '');
    }
    previous = rows;
    if (out) output.write(out + reset);
  }

  function change() {
    const row = current();
    state.id = row?.id;
    // Keep consuming the confirmation if the target disappears. The next
    // Enter belongs to that prompt, never to the newly selected session.
    if (prompt?.id && (prompt.id !== state.id || row.status !== 'running')) {
      prompt = { mode: 'gone', label: 'Session gone. Enter or Esc to dismiss.', text: '' };
    }
    if (details || frame?.id !== state.id || row?.private) frame = null;
    draw();
    updatePreview();
  }

  function filter() {
    items = all.filter(item => item.name.toLowerCase().includes(state.query.toLowerCase()));
    index = Math.max(0, items.findIndex(item => item.id === state.id));
    change();
  }

  function event(e) {
    if (stopped || e.event !== 'screen' || e.sessionId !== state.id) return;
    if (pending) return pending.push(e);
    if (e.subscriptionId !== subscription?.subscriptionId) return;
    if (e.kind === 'forgotten') subscription = null;
    const row = current();
    if (row?.id === e.sessionId) Object.assign(row, e.info);
    if (e.info.private || e.kind === 'privacy' || e.kind === 'forgotten') frame = null;
    if (e.snapshot && !e.info.private && e.kind !== 'forgotten' && e.kind !== 'privacy') {
      if (typeof e.snapshot.revision === 'number') lastRevisions.set(e.sessionId, e.snapshot.revision);
      frame = applyFrame(frame, e.snapshot);
      if (!frame) {
        updatePreview();
        return;
      }
    }
    if (e.kind === 'change' && frame) paintTimer ??= setTimeout(draw, 32);
    else draw();
  }

  async function clearSubscription() {
    const active = subscription;
    subscription = null;
    if (!active) return;
    try { await client.request('unsubscribe', { subscriptionId: active.subscriptionId }); }
    catch (error) {
      if (!['SUBSCRIPTION_NOT_FOUND', 'DISCONNECTED', 'STATE_UNKNOWN'].includes(error.code)) throw error;
    }
  }

  // Serialize switches. A reply can arrive after another selection, or in
  // the same socket read as a privacy event for the new subscription.
  function updatePreview() {
    if (pending || stopped || !capabilities.includes('subscribe')) return;
    const target = () => !details && can('read') && !current()?.private ? state.id : undefined;
    const want = target();
    if (subscription?.id === want && (!subscription || frame)) return;
    const wantKey = want ? backoffKey(want, current(), lastRevisions.get(want)) : null;
    const blocked = want ? subscribeBackoff.get(want) : null;
    if (!subscription && blocked && blocked.key === wantKey && now() < blocked.until) return;

    const queue = [];
    pending = queue;
    const run = (async () => {
      let queued;
      let failedId;
      let failedKey;
      try {
        if (subscription) {
          const { subscriptionId } = subscription;
          subscription = null;
          // Forgetting a session also cancels the subscription at the broker.
          try { await client.request('unsubscribe', { subscriptionId }); }
          catch (error) { if (error.code !== 'SUBSCRIPTION_NOT_FOUND') throw error; }
        }
        const id = target();
        if (stopped || !id) return;
        const key = backoffKey(id, current(), lastRevisions.get(id));
        const activeBackoff = subscribeBackoff.get(id);
        if (activeBackoff && activeBackoff.key === key && now() < activeBackoff.until) return;
        failedId = id;
        failedKey = key;
        const { subscriptionId, snapshot } = await client.request('subscribe', { session: id });
        subscription = { id, subscriptionId };
        subscribeBackoff.delete(id);
        if (typeof snapshot?.revision === 'number') lastRevisions.set(id, snapshot.revision);
        if (message.startsWith('Preview unavailable: ')) message = '';
        if (!stopped && id === target()) {
          frame = snapshot.private ? null : snapshot;
          queued = queue;
        }
      } catch (error) {
        frame = null;
        if (failedId) {
          const prev = subscribeBackoff.get(failedId);
          const attempts = prev && prev.key === failedKey ? prev.attempts + 1 : 1;
          const delayMs = Math.min(maxBackoffMs, baseBackoffMs * (2 ** (attempts - 1)));
          subscribeBackoff.set(failedId, { key: failedKey, attempts, until: now() + delayMs });
        }
        if (!message || message.startsWith('Preview unavailable: ')) {
          message = 'Preview unavailable: ' + error.code;
        }
        draw();
        return;
      } finally {
        if (pending === queue) pending = null;
      }
      if (queued) {
        for (const e of queued) event(e);
        if (!pending) draw();
      }
      if (!stopped && !pending && (subscription?.id !== target() || (subscription && !frame))) updatePreview();
    })();
    previewTask = run.finally(() => { if (previewTask === run) previewTask = null; });
  }

  async function refresh() {
    try {
      all = await client.request('list', { details: true });
      const liveIds = new Set(all.map(item => item.id));
      for (const id of subscribeBackoff.keys()) if (!liveIds.has(id)) subscribeBackoff.delete(id);
      for (const id of lastRevisions.keys()) if (!liveIds.has(id)) lastRevisions.delete(id);
      for (const id of openRequests.keys()) if (!liveIds.has(id)) openRequests.delete(id);
      if (!stopped) filter();
    } catch (error) {
      finish({ error });
    }
  }

  function openRequestId(sessionId) {
    const t = now();
    const prev = openRequests.get(sessionId);
    if (prev && (prev.pending || t - prev.at < openDedupMs)) {
      prev.at = t;
      prev.pending = true;
      return prev.requestId;
    }
    const entry = { requestId: `tui-${sessionId.slice(0, 8)}-${randomUUID().slice(0, 8)}`, at: t, pending: true };
    openRequests.set(sessionId, entry);
    return entry.requestId;
  }

  async function action(method, params) {
    busy = true;
    message = 'Working...';
    draw();
    try {
      const result = await client.request(method, params, 16000);
      if (method === 'create') {
        state.query = '';
        state.id = result.id;
      }
      message = method === 'open' ? (result.state === 'attached' ? 'Window opened' : result.reason || result.state) :
        method === 'close' && result.pending ? 'Closing...' :
        method === 'forget' ? 'Session forgotten' : '';
    } catch (error) {
      message = error.code + ' - check session state before retrying';
    } finally {
      if (method === 'open') {
        const entry = openRequests.get(params.session);
        if (entry && entry.requestId === params.requestId) {
          entry.pending = false;
          entry.at = now();
        }
      }
      if (!stopped) await refresh();
      busy = false;
    }
  }

  function keys(key) {
    if (stopped) return;
    if (key === '\x03') return finish();
    if (busy) return;
    message = '';
    const row = current();
    if (prompt) {
      if (prompt.mode === 'gone') {
        if (['\x1b', '\r', '\n'].includes(key)) prompt = null;
        return draw();
      }
      if (key === '\x1b') prompt = null;
      else if (key === '\r' || key === '\n') {
        const { mode, text, id } = prompt;
        prompt = null;
        if (mode === 'close') {
          if (text === 'yes' && row?.id === id && row.status === 'running') return action('close', { session: id });
          message = 'Cancelled';
        } else if (mode === 'new') {
          return action('create', { name: text.trim() || undefined, cwd: client.sshHost ? undefined : process.cwd(),
            operationId: randomUUID() });
        } else {
          state.query = text;
          return filter();
        }
      } else if (key === '\x7f' || key === '\b') prompt.text = [...prompt.text].slice(0, -1).join('');
      else if (!/[\x00-\x1f\x7f-\x9f]/.test(key)) prompt.text = fit(prompt.text + key, 100).text;
      return draw();
    }
    if (key === '\x1b[A' || key === '\x1bOA') index = Math.max(0, index - 1);
    else if (key === '\x1b[B' || key === '\x1bOB') index = Math.min(Math.max(0, items.length - 1), index + 1);
    else if (key === '\x1b') {
      details = false;
      state.query = '';
      return filter();
    } else if (key === '/') prompt = { mode: 'search', label: 'Find: ', text: '' };
    else if (key.toLowerCase() === 'q') return finish();
    else if (key.toLowerCase() === 'd') details = !details;
    else if (key.toLowerCase() === 'n' && manage && can('create')) {
      prompt = { mode: 'new', label: 'New shell name (Enter for default): ', text: '' };
    } else if (row && can('attach') && ['\r', '\n', 'v', 'V'].includes(key)) {
      return finish({ session: row.id, readOnly: !can('human-input') || key.toLowerCase() === 'v' });
    } else if (row?.status === 'running' && key.toLowerCase() === 'o' && canOpen) {
      return action('open', { session: row.id, requestId: openRequestId(row.id), autoTakeover: autoTakeover() ? undefined : false });
    } else if (row?.status === 'running' && key.toLowerCase() === 'k' && manage && can('close')) {
      prompt = { mode: 'close', id: row.id, label: 'Kill ' + row.id.slice(0, 8) + ' ' + fit(row.name, 24).text + '? Type yes: ', text: '' };
    } else if (row && key.toLowerCase() === 'f' && canForget) {
      if (row.status === 'exited' || row.status === 'lost') return action('forget', { session: row.id });
      message = 'Only exited or lost sessions can be forgotten';
    }
    change();
  }

  const parser = viewerInput({
    keys(chunk) {
      if (chunk.startsWith('\x1b')) return keys(chunk);
      for (const key of chunk) {
        const editing = prompt;
        keys(key);
        if (stopped || busy || (editing && !prompt) || (!editing && prompt?.mode === 'close')) break;
      }
    },
    mouse() {}, paste() {}, warning() {},
  });
  const resized = () => { previous = []; output.write('\x1b[2J'); draw(); };
  const quit = () => finish();
  const disconnected = () => finish({ error: new BridgeError('DISCONNECTED', 'Broker disconnected. Check the session before retrying.') });
  const raw = input.isRaw;
  client.on('event', event);
  client.once('closed', disconnected);
  input.once('end', quit);
  input.once('close', quit);
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
  let choice;
  try {
    input.setRawMode(true);
    input.setEncoding('utf8');
    output.write('\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h\x1b[2J\x1b[H');
    input.on('data', parser.write);
    input.resume();
    output.on('resize', resized);
    const poll = async () => {
      if (!busy) await refresh();
      if (!stopped) refreshTimer = setTimeout(poll, pollMs);
    };
    poll();
    choice = await done;
    return choice;
  } finally {
    clearTimeout(refreshTimer);
    clearTimeout(paintTimer);
    parser.dispose();
    client.off('event', event);
    client.off('closed', disconnected);
    input.off('data', parser.write);
    input.off('end', quit);
    input.off('close', quit);
    output.off('resize', resized);
    process.off('SIGINT', quit);
    process.off('SIGTERM', quit);
    input.pause();
    input.setRawMode(raw);
    output.write(reset + '\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l');
    if (choice && !choice.error) {
      await previewTask?.catch(() => {});
      await clearSubscription().catch(() => {});
    }
  }
}

export async function runTui({
  connect = connectBridge,
  browseFn = browse,
  attachFn = attachTerminal,
} = {}) {
  const state = { query: '' };
  let client = null;
  let clientClosed = false;
  const onClosed = () => { clientClosed = true; };
  const dropClient = () => {
    if (!client) return;
    client.off?.('closed', onClosed);
    client.close();
    client = null;
    clientClosed = false;
  };
  try {
    for (;;) {
      if (!client || clientClosed) {
        dropClient();
        client = await connect();
        clientClosed = false;
        client.once?.('closed', onClosed);
      }
      const choice = await browseFn(client, state);
      if (!choice) return;
      if (choice.error) throw choice.error;
      const needNarrowed = choice.readOnly && client.hello.access.permissions.includes('human-input');
      if (needNarrowed) {
        let viewer;
        try {
          viewer = await connect({ role: 'observer' });
          requireValue(viewer.hello.brokerInstanceId === client.hello.brokerInstanceId &&
            viewer.hello.access.principalId === client.hello.access.principalId, 'STALE_INSTANCE', 'Broker or identity changed.');
          await attachFn(viewer, choice.session);
          state.message = '';
        } catch (error) {
          state.message = 'Attach failed: ' + error.code;
        } finally {
          viewer?.close();
        }
      } else {
        let attachedViewId;
        const reused = {
          hello: client.hello,
          on: (...args) => client.on(...args),
          once: (...args) => client.once(...args),
          off: (...args) => client.off(...args),
          async request(method, params, timeoutMs) {
            const result = await client.request(method, params, timeoutMs);
            if (method === 'attach' && result?.viewId) attachedViewId = result.viewId;
            return result;
          },
        };
        try {
          await attachFn(reused, choice.session);
          state.message = '';
        } catch (error) {
          state.message = 'Attach failed: ' + error.code;
        } finally {
          if (attachedViewId && !clientClosed) {
            try {
              await client.request('detach', { viewId: attachedViewId });
            } catch (error) {
              if (!['NOT_ATTACHED', 'VIEW_NOT_FOUND'].includes(error.code)) dropClient();
            }
          }
          if (clientClosed) dropClient();
        }
      }
    }
  } finally {
    dropClient();
  }
}

async function main() {
  if (process.argv[2] === '--help') {
    console.log('vtbtui   Browse the current VTB runtime. Set VTB_RUNTIME_DIR for a custom broker.\n' +
      'Up/Down select, Enter attach, V watch, F forget exited/lost, Ctrl+] d return, Q quit without closing sessions.');
    return;
  }
  requireValue(process.argv.length === 2, 'INVALID_ARGUMENTS', 'Run vtbtui --help for usage.');
  requireValue(defaultInput.isTTY && defaultOutput.isTTY, 'TERMINAL_REQUIRED', 'Run vtbtui in an interactive terminal.');
  await runTui();
}

function isEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  try {
    await main();
  } catch (error) {
    console.error(fit(error instanceof BridgeError ? error.message : 'Unable to open the session manager.', 256).text);
    process.exitCode = 1;
  }
}
