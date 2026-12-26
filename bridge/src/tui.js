#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { attachTerminal, fit } from './attach.js';
import { BridgeError, requireValue } from './errors.js';
import { guidedEnabled, setGuided } from './guided.js';
import { connectBridge, requireLocalOperator } from './ipc.js';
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

export function layout({ items, index, frame, details, footer, message, query, guided,
  width = defaultOutput.columns || 80, height = defaultOutput.rows || 24 }) {
  width = Math.max(1, width);
  height = Math.max(1, height);
  const body = Math.max(0, height - (message ? 2 : 1));
  const row = items[index];
  const label = text => fit(' ' + text, width).text;
  const rows = [bar + field(' VTB   |   Protocol ' + protocol + '   |   ' + items.length + (items.length === 1 ? ' session' : ' sessions') +
    (query ? '   / ' + query : ''), width)];
  const inner = Math.max(0, width - 2);
  const table = (name, creator, time, controller, status) => {
    if (!inner) return '';
    if (width >= 69) {
      const size = Math.max(10, Math.min(34, width - 59));
      return fit(field(name, size) + '  ' + field(creator, 15) + '  ' + time + '  ' +
        field(controller, 14) + '  ' + status, inner).text;
    }
    const statusWidth = 7;
    if (width >= 54) {
      const creatorWidth = 10;
      const controlWidth = 13;
      const nameWidth = Math.max(6, inner - creatorWidth - controlWidth - statusWidth - 6);
      return fit(field(name, nameWidth) + '  ' + field(creator, creatorWidth) + '  ' +
        field(controller, controlWidth) + '  ' + status, inner).text;
    }
    if (width >= 34) {
      const controlWidth = 13;
      const nameWidth = Math.max(6, inner - controlWidth - statusWidth - 4);
      return fit(field(name, nameWidth) + '  ' + field(controller, controlWidth) + '  ' + status, inner).text;
    }
    const nameWidth = Math.max(1, inner - statusWidth - 2);
    if (inner <= statusWidth + 2) return fit(status, inner).text;
    return fit(field(name, nameWidth) + '  ' + status, inner).text;
  };
  const infoLines = [];
  if (details && row) {
    infoLines.push('Session  ' + row.id);
    if (guided !== undefined) infoLines.push('Guided prompts  ' + guided);
    infoLines.push('Program  ' + row.program + '  PID ' + row.pid,
      'Created  ' + localTime(row.createdAt) + '  ' + (row.createdBy?.displayName ?? 'Unknown'),
      'Control  ' + owner(row) + '  |  ' + row.status + '  |  ' + row.viewerCount + ' views',
      'Size     ' + row.size.cols + ' x ' + row.size.rows +
        (row.captureOutput === undefined ? '' : '  |  Capture ' + (row.captureOutput ? 'on' : 'off')));
    if (!row.private && row.creationContext?.target) infoLines.push('Target declared at creation  ' + row.creationContext.target);
    if (!row.private && row.creationContext?.remoteTask) infoLines.push('Task declared at creation  ' + row.creationContext.remoteTask);
  }
  rows.push(muted + field('', Math.min(2, width)) + table('Session', 'Created by', 'Created at ', 'Control', 'Status'));
  // Give the selected row and all detail fields priority. More list rows
  // are shown only when they leave room for the complete details.
  const listRoom = Math.floor((height - 4) / 2);
  const maxList = details ? Math.min(listRoom, body - 3 - infoLines.length) : listRoom;
  const capacity = Math.max(1, Math.min(items.length, Math.max(1, maxList)));
  const first = Math.max(0, Math.min(index - Math.floor(capacity / 2), items.length - capacity));
  for (const item of items.slice(first, first + capacity)) {
    const line = table(item.name, item.createdBy?.displayName ?? 'Unknown', localTime(item.createdAt),
      owner(item), item.status);
    const prefix = item === row ? selected + field('> ', Math.min(2, width)) : field('', Math.min(2, width));
    rows.push(prefix + line);
  }
  if (!row) rows.push(label(query ? 'No matches' : 'No sessions'));
  else if (body - rows.length >= 2) {
    rows.push(bar + field(details ? ' Details' : ' Preview   |   Read only   |   ' + row.name, width));
    const room = Math.max(0, body - rows.length);
    if (details) {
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
  if (previous?.id === next.id && next.revision < previous.revision) return previous;
  if (!next.incremental) return next.grid?.length === next.size.rows && Array.from(next.grid).every(Boolean) ? next : null;
  if (previous?.id !== next.id || previous.revision !== next.baseRevision) return null;
  const grid = previous.grid.slice(next.scrollUp ?? 0, (next.scrollUp ?? 0) + next.size.rows);
  grid.length = next.size.rows;
  for (const change of next.changes) {
    if (change.row < 0 || change.row >= grid.length || !change.cells) return null;
    grid[change.row] = change.cells;
  }
  return Array.from(grid).every(Boolean) ? { ...next, grid } : null;
}

function backoffKey(id, row, lastRevision) {
  return [id, lastRevision ?? '', row?.control?.generation ?? '', row?.status ?? ''].join(':');
}

const canForgetSession = row => ['exited', 'lost'].includes(row?.status);

export async function browse(client, state, {
  input = defaultInput,
  output = defaultOutput,
  now = () => Date.now(),
  baseBackoffMs = 2000,
  maxBackoffMs = 30000,
  openDedupMs = 3000,
  pollMs = 1000,
  platform = process.platform,
  readGuided = guidedEnabled,
  writeGuided = setGuided,
} = {}) {
  const { access, capabilities, brokerInstanceId } = client.hello;
  const can = permission => access.permissions.includes(permission);
  const manage = access.role === 'control';
  const canOpen = manage && can('open') && !client.sshHost && platform === 'win32';
  const canForget = manage && can('forget');
  let canGuide = manage && can('human-input') && can('read') && !client.sshHost;
  if (canGuide) {
    try { requireLocalOperator(); }
    catch { canGuide = false; }
  }
  const eligibleGuide = row => canGuide && row?.status === 'running' && !row.private;
  const listParams = { details: true, ...(capabilities.includes('list.creationContext') && { creationContext: true }) };
  const footer = ['Up/Down', can('attach') && (can('human-input') ? 'Enter Attach   V Watch' : 'Enter Watch'),
    manage && can('create') && 'N New', canOpen && 'O Open', 'D Details', '/ Find',
    manage && can('close') && 'K Kill', canForget && 'F Forget', 'Q Quit'].filter(Boolean).join('   ');
  let all = [], items = [], index = 0, previous = [];
  let frame, subscription, pending, prompt, refreshTimer, paintTimer, previewTask, guided;
  let message = state.message || '', details = false, busy = false, stopped = false;
  let replayingEvents = false;
  let unsafeClient = false, refreshVersion = 0, guidedVersion = 0, metadataVersion = 0;
  const subscribeBackoff = state.subscribeBackoff ??= new Map();
  const lastRevisions = state.lastRevisions ??= new Map();
  const openRequests = state.openRequests ??= new Map();
  let finish;
  const done = new Promise(resolve => { finish = action => {
    if (stopped) return;
    stopped = true;
    resolve(action);
  }; });
  const current = () => items[index];

  function previewFailure(row) {
    if (!row || details || frame || row.private) return '';
    const failure = subscribeBackoff.get(row.id);
    return failure ? 'Preview unavailable: ' + failure.code : '';
  }

  function guideLabel(row) {
    if (!details || !row) return undefined;
    if (!eligibleGuide(row)) return 'Off (unavailable)';
    if (guided?.id !== row.id) return 'Checking...';
    return (guided.enabled ? 'On' : 'Off') + '  |  G Toggle';
  }

  function draw() {
    if (stopped || replayingEvents) return;
    clearTimeout(paintTimer);
    paintTimer = null;
    const hint = prompt ? prompt.label + prompt.text : message || previewFailure(current());
    const rows = layout({
      items, index, frame, details, footer, message: hint, query: state.query, guided: guideLabel(current()),
      width: output.columns, height: output.rows,
    });
    let out = '';
    for (let i = 0; i < rows.length; i++) {
      if (previous[i] !== rows[i]) out += '\x1b[' + (i + 1) + ';1H' + reset + '\x1b[2K' + (rows[i] ?? '');
    }
    previous = rows;
    if (out) output.write(out + reset);
  }

  function updateGuided() {
    const version = ++guidedVersion;
    const row = current();
    if (!details || !eligibleGuide(row)) {
      guided = null;
      return;
    }
    const id = row.id;
    readGuided(brokerInstanceId, id).catch(() => false).then(enabled => {
      if (!stopped && guidedVersion === version && details && current()?.id === id && eligibleGuide(current())) {
        guided = { id, enabled: enabled === true };
        draw();
      }
    });
  }

  function checkPrompt(row) {
    if (prompt?.id && (prompt.id !== row?.id ||
        (prompt.mode === 'close' ? row.status !== 'running' : !canForgetSession(row)))) {
      prompt = { mode: 'gone', label: 'Session gone. Enter or Esc to dismiss.', text: '' };
    }
  }

  function change() {
    const row = current();
    state.id = row?.id;
    // Keep consuming the confirmation if the target disappears. The next
    // Enter belongs to that prompt, never to the newly selected session.
    checkPrompt(row);
    if (details || frame?.id !== state.id || row?.private) frame = null;
    draw();
    updateGuided();
    updatePreview();
  }

  function filter() {
    items = all.filter(item => item.name.toLowerCase().includes(state.query.toLowerCase()));
    index = Math.max(0, items.findIndex(item => item.id === state.id));
    change();
  }

  function event(e) {
    if (stopped || e.event !== 'screen') return;
    if (pending) {
      // Keep the pending feed's events even if selection has moved away:
      // the user can return to that session before subscribe is confirmed.
      if (pending.id === e.sessionId) {
        if (pending.events.length >= 32) {
          const row = all.find(item => item.id === e.sessionId);
          recordFailure(e.sessionId, backoffKey(e.sessionId, row, lastRevisions.get(e.sessionId)), 'PREVIEW_OVERFLOW');
          reconnect();
        } else pending.events.push(e);
      }
      return;
    }
    if (e.sessionId !== state.id || e.subscriptionId !== subscription?.subscriptionId) return;
    if (e.kind === 'forgotten') {
      metadataVersion++;
      subscription = null;
      frame = null;
      all = all.filter(item => item.id !== e.sessionId);
      return filter();
    }
    const row = current();
    if (row?.id !== e.sessionId) return;
    if (e.info.control.generation < row.control.generation) return;
    if (e.kind !== 'change' || e.info.private !== row.private || e.info.status !== row.status ||
        e.info.control.generation !== row.control.generation) metadataVersion++;
    Object.assign(row, e.info);
    checkPrompt(row);
    if (row.private || e.kind === 'privacy') frame = null;
    if (e.snapshot && !row.private) {
      frame = applyFrame(frame, e.snapshot);
      if (!frame) {
        draw();
        updatePreview();
        return;
      }
      lastRevisions.set(e.sessionId, frame.revision);
    }
    if (e.kind === 'change' && frame) paintTimer ??= setTimeout(draw, 32);
    else draw();
  }

  async function clearSubscription() {
    if (!subscription) return;
    try { await client.request('unsubscribe', { subscriptionId: subscription.subscriptionId }, 5000); }
    catch (error) {
      if (error.code !== 'SUBSCRIPTION_NOT_FOUND') throw error;
    }
    subscription = null;
  }

  function reconnect() {
    unsafeClient = true;
    if (!stopped) {
      state.message = 'Preview connection reset. Check the selected session.';
      finish({ reconnect: true });
    }
  }

  // An existing feed can remain subscribed during interactive privacy: the
  // broker sends redacted info and a fresh frame when disclosure resumes.
  function target() {
    const row = current();
    return !details && can('read') && row && (!row.private || subscription?.id === row.id) ? row.id : undefined;
  }

  function backoff(id) {
    const blocked = subscribeBackoff.get(id);
    const row = current();
    return blocked && blocked.key === backoffKey(id, row, lastRevisions.get(id)) && now() < blocked.until;
  }

  function recordFailure(id, key, code) {
    const previous = subscribeBackoff.get(id);
    const attempts = previous?.key === key ? previous.attempts + 1 : 1;
    const delayMs = Math.min(maxBackoffMs, baseBackoffMs * (2 ** (attempts - 1)));
    subscribeBackoff.set(id, { key, attempts, until: now() + delayMs, code });
  }

  // Serialize switches. A reply can arrive after another selection, or in
  // the same socket read as a privacy event for the new subscription.
  function updatePreview() {
    if (previewTask || stopped || !capabilities.includes('subscribe')) return;
    const want = target();
    if (subscription?.id === want && (!subscription || frame || current()?.private)) return;
    if (!subscription && (!want || backoff(want))) return;

    const queue = { id: undefined, events: [] };
    pending = queue;
    async function switchFeed() {
      try {
        // Any unsubscribe outcome other than a confirmed absent feed is
        // uncertain. The connection must be discarded before another use.
        try { await clearSubscription(); }
        catch { return reconnect(); }
        const id = target();
        if (stopped || !id || backoff(id)) return;
        const key = backoffKey(id, current(), lastRevisions.get(id));
        queue.id = id;
        let response;
        try { response = await client.request('subscribe', { session: id }); }
        catch (error) {
          if (stopped) return;
          recordFailure(id, key, error.code);
          // A timed-out subscribe may have succeeded. Never reuse a
          // connection that could contain a subscription we cannot name.
          if (['REQUEST_TIMEOUT', 'STATE_UNKNOWN', 'DISCONNECTED', 'ALREADY_SUBSCRIBED'].includes(error.code)) reconnect();
          return;
        }
        const { subscriptionId, snapshot } = response;
        subscription = { id, subscriptionId };
        if (stopped) return;
        if (snapshot.id !== id) return reconnect();
        subscribeBackoff.delete(id);
        if (id === target()) {
          const row = current();
          frame = null;
          if (snapshot.control.generation >= row.control.generation) {
            if (snapshot.private !== row.private || snapshot.status !== row.status ||
                snapshot.control.generation !== row.control.generation) metadataVersion++;
            Object.assign(row, { private: snapshot.private, status: snapshot.status, control: snapshot.control, size: snapshot.size });
            checkPrompt(row);
            if (!row.private) {
              frame = applyFrame(null, snapshot);
              if (frame) lastRevisions.set(id, frame.revision);
              else recordFailure(id, backoffKey(id, row, lastRevisions.get(id)), 'INVALID_FRAME');
            }
          } else {
            recordFailure(id, backoffKey(id, row, lastRevisions.get(id)), 'STALE_FRAME');
          }
        }
      } finally {
        pending = null;
        // The complete buffered state must be applied before any repaint.
        // A control event followed by privacy must not flash the old frame.
        replayingEvents = true;
        try { for (const e of queue.events) event(e); }
        finally { replayingEvents = false; }
        draw();
      }
    }
    previewTask = switchFeed().catch(reconnect).finally(() => {
      previewTask = null;
      updatePreview();
    });
  }

  async function refresh() {
    const version = ++refreshVersion;
    const metadata = metadataVersion;
    try {
      const next = await client.request('list', listParams);
      if (stopped || version !== refreshVersion || metadata !== metadataVersion) return;
      all = next;
      const liveIds = new Set(all.map(item => item.id));
      for (const id of subscribeBackoff.keys()) if (!liveIds.has(id)) subscribeBackoff.delete(id);
      for (const id of lastRevisions.keys()) if (!liveIds.has(id)) lastRevisions.delete(id);
      for (const id of openRequests.keys()) if (!liveIds.has(id)) openRequests.delete(id);
      filter();
    } catch (error) {
      if (version === refreshVersion) finish({ error });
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
    const entry = { requestId: randomUUID(), at: t, pending: true };
    openRequests.set(sessionId, entry);
    return entry.requestId;
  }

  async function action(method, params) {
    busy = true;
    message = 'Working...';
    draw();
    try {
      const result = await client.request(method, params, method === 'open' ? undefined : 16000);
      if (stopped) return;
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

  async function toggleGuided(id, enabled) {
    busy = true;
    ++guidedVersion;
    message = 'Working...';
    draw();
    let published = false;
    try {
      // Resolve against the same connection immediately before and after
      // writing this exact UUID. A stale Details row cannot enable another PTY.
      const before = await client.request('list', listParams);
      requireValue(!stopped && eligibleGuide(before.find(row => row.id === id)), 'SESSION_NOT_AVAILABLE', 'Session is no longer eligible.');
      await writeGuided(brokerInstanceId, id, enabled);
      published = true;
      const after = await client.request('list', listParams);
      requireValue(eligibleGuide(after.find(row => row.id === id)), 'SESSION_NOT_AVAILABLE', 'Session is no longer eligible.');
      guided = { id, enabled };
      message = 'Guided prompts ' + (enabled ? 'enabled' : 'disabled');
    } catch (error) {
      // If an enabling write could not be confirmed against the live
      // session, remove it. Loss of confirmation must fail closed.
      let rollbackError;
      if (enabled && published) {
        try { await writeGuided(brokerInstanceId, id, false); }
        catch (failure) { rollbackError = failure; }
      }
      guided = null;
      message = rollbackError ? 'Guided disable unconfirmed: ' + (rollbackError.code || 'LOCAL_ERROR') :
        'Guided setting unavailable: ' + (error.code || 'LOCAL_ERROR');
    } finally {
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
        if (mode === 'close' || mode === 'forget') {
          const eligible = mode === 'close' ? row?.status === 'running' : canForgetSession(row);
          if (text === 'yes' && row?.id === id && eligible) return action(mode, { session: id });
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
      if (canForgetSession(row)) {
        prompt = { mode: 'forget', id: row.id, label: 'Forget ' + row.id.slice(0, 8) + ' ' + fit(row.name, 24).text + '? Type yes: ', text: '' };
      } else message = 'Only exited or lost sessions can be forgotten';
    } else if (key.toLowerCase() === 'g' && details && eligibleGuide(row)) {
      if (guided?.id === row.id) return toggleGuided(row.id, !guided.enabled);
    }
    change();
  }

  const parser = viewerInput({
    keys(chunk) {
      if (chunk.startsWith('\x1b')) return keys(chunk);
      for (const key of chunk) {
        const editing = prompt;
        keys(key);
        if (stopped || busy || (editing && !prompt) || (!editing && ['close', 'forget'].includes(prompt?.mode))) break;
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
    // The request may still be installing a feed. Closing this connection
    // is the only assured cancellation if the subscription ID is unknown.
    if (previewTask) unsafeClient = true;
    if (!unsafeClient && !choice?.error) {
      try { await clearSubscription(); }
      catch { unsafeClient = true; }
    }
  }
  if (choice && unsafeClient) return { ...choice, reconnect: true };
  return choice;
}

export async function runTui({
  connect = connectBridge,
  browseFn = browse,
  attachFn = attachTerminal,
} = {}) {
  const state = { query: '' };
  let client = null;
  let clientClosed = false;
  let identity;
  const onClosed = () => { clientClosed = true; };
  const dropClient = () => {
    if (!client) return;
    client.off?.('closed', onClosed);
    client.close();
    client = null;
    clientClosed = false;
  };
  const sameIdentity = candidate => candidate.hello.brokerInstanceId === identity.brokerInstanceId &&
    candidate.hello.access.principalId === identity.principalId;
  async function connectMain() {
    const candidate = await connect();
    if (identity && !sameIdentity(candidate)) {
      candidate.close();
      throw new BridgeError('STALE_INSTANCE', 'Broker or identity changed. Reopen the session manager.');
    }
    identity ??= { brokerInstanceId: candidate.hello.brokerInstanceId, principalId: candidate.hello.access.principalId };
    client = candidate;
    clientClosed = false;
    client.once('closed', onClosed);
  }
  try {
    for (;;) {
      if (!client || clientClosed) {
        dropClient();
        await connectMain();
      }
      const choice = await browseFn(client, state);
      if (!choice) return;
      if (choice.error && !choice.reconnect) throw choice.error;
      if (choice.reconnect || clientClosed) {
        dropClient();
        await connectMain();
        if (!choice.session) continue;
      }
      const needNarrowed = choice.readOnly && client.hello.access.role !== 'observer';
      if (needNarrowed) {
        let viewer;
        try {
          viewer = await connect({ role: 'observer' });
          requireValue(sameIdentity(viewer), 'STALE_INSTANCE', 'Broker or identity changed.');
          requireValue(viewer.hello.access.role === 'observer' && !viewer.hello.access.permissions.includes('human-input') &&
            !viewer.hello.access.permissions.includes('resize'), 'FORBIDDEN', 'The viewer is not read only.');
          await attachFn(viewer, choice.session);
          state.message = '';
        } catch (error) {
          state.message = 'Attach failed: ' + error.code;
        } finally {
          viewer?.close();
        }
      } else {
        const connection = client;
        let attachRequested = false, attachedViewId, pendingRequests = 0;
        const reused = {
          hello: connection.hello,
          on: (...args) => connection.on(...args),
          once: (...args) => connection.once(...args),
          off: (...args) => connection.off(...args),
          async request(method, params, timeoutMs) {
            if (method === 'attach') attachRequested = true;
            pendingRequests++;
            try {
              const result = await connection.request(method, params, timeoutMs);
              if (method === 'attach') attachedViewId = result.viewId;
              return result;
            } finally {
              pendingRequests--;
            }
          },
        };
        try {
          await attachFn(reused, choice.session);
          state.message = '';
        } catch (error) {
          state.message = 'Attach failed: ' + error.code;
        } finally {
          if (clientClosed || pendingRequests || attachRequested && !attachedViewId) {
            // Ctrl+C, timeout, a lost attach reply or another outstanding
            // viewer request makes manual cleanup uncertain. Disconnect to
            // release all connection-scoped resources on the broker.
            dropClient();
          } else if (attachedViewId) {
            try {
              await connection.request('detach', { viewId: attachedViewId }, 5000);
            } catch (error) {
              // VIEW_NOT_FOUND can mean a *different* view is still bound.
              if (error.code !== 'NOT_ATTACHED') dropClient();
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
      'Up/Down select, Enter attach, V watch, D details (G toggles local guided prompts), F confirm forget exited/lost,\n' +
      'Ctrl+] d return, Q quit without closing sessions.');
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
