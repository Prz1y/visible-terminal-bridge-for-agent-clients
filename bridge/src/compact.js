// Agent presentation only. Do not cache screens here: disclosure, lifetime
// and the choice of a valid delta base belong to the broker.
function session(value) {
  const out = { ...value, control: { ...value.control } };
  for (const key of ['exit', 'exitedAt', 'lostAt']) if (out[key] === null) delete out[key];
  for (const key of ['agent', 'viewId', 'principalId', 'expiresAt']) {
    if (out.control[key] === null) delete out.control[key];
  }
  if (!out.control.disconnected) delete out.control.disconnected;
  if (!out.control.private) delete out.control.private;
  // Session identity is immutable for the lifetime of the same UUID.
  if (value.incremental) {
    delete out.createdAt;
    delete out.program;
    delete out.name;
  }
  return out;
}

// Keep searchable text once. A plain row is one code point per column
// followed by empty cells. Only exceptions need an overlay. Coordinates
// refer to terminal columns, never UTF-16 offsets.
function rowLayout(row, cols) {
  const layout = {};
  if (row.wrapped) layout.wrapped = true;
  let col = 0, emptyStart;
  for (const { cells, width, ...attrs } of row.runs) {
    if (width !== 1 || Object.keys(attrs).length) {
      (layout.spans ??= []).push({ col, count: cells.length, ...(width === 1 ? {} : { width }), ...attrs });
    }
    for (const cell of cells) {
      if (!cell) {
        emptyStart ??= col;
      } else {
        if (emptyStart !== undefined) {
          (layout.empty ??= []).push([emptyStart, col - emptyStart]);
          emptyStart = undefined;
        }
        if (cell.length > 1) {
          const count = Array.from(cell).length;
          if (count > 1) (layout.joined ??= []).push([col, count]);
        }
      }
      col += width;
    }
  }
  if (col !== cols) layout.cols = col;
  return Object.keys(layout).length ? layout : undefined;
}

// Keep every value and its order. Group identical lines or lines differing
// in exactly one whitespace-delimited field. Never infer a numeric range or
// suppress an outlier. Short or unrelated lines stay directly readable.
function packLines(out, key, lines) {
  const blocks = [];
  for (let i = 0; i < lines.length;) {
    const first = lines[i];
    let end = i + 1;
    while (end < lines.length && lines[end] === first) end++;
    if (end > i + 1) {
      const block = { repeat: end - i, text: first };
      if (JSON.stringify(block).length < JSON.stringify(lines.slice(i, end)).length) blocks.push(block);
      else blocks.push(...lines.slice(i, end));
      i = end;
      continue;
    }
    if (i + 2 < lines.length && /\s/u.test(first)) {
      const a = first.split(/(\s+)/u), b = lines[i + 1].split(/(\s+)/u);
      const n = a.findIndex((field, j) => field !== b[j]);
      if (n >= 0 && n % 2 === 0 && a.length > 1 && a.length === b.length &&
          a.slice(n + 1).every((v, j) => v === b[n + 1 + j])) {
        const prefix = a.slice(0, n).join(''), suffix = a.slice(n + 1).join('');
        const values = [a[n], b[n]];
        for (end = i + 2; end < lines.length; end++) {
          const line = lines[end];
          if (line.length < prefix.length + suffix.length || !line.startsWith(prefix) || !line.endsWith(suffix)) break;
          const value = line.slice(prefix.length, line.length - suffix.length);
          if (/\s/u.test(value)) break;
          values.push(value);
        }
        if (values.length >= 3 && (prefix || suffix)) {
          blocks.push({ prefix, values, suffix });
          i = end;
          continue;
        }
      }
    }
    blocks.push(first);
    i++;
  }
  if (blocks.length < lines.length && JSON.stringify(blocks).length + 8 < JSON.stringify(lines).length) {
    delete out[key];
    out[key === 'lines' ? 'lineBlocks' : 'historyBlocks'] = blocks;
  } else out[key] = lines;
}

function screen(value) {
  const out = value.control ? session(value) : { ...value };
  out.modes = Object.fromEntries(Object.entries(value.modes).filter(([, v]) => v !== false && v !== 'none'));
  if (value.lines) {
    let end = value.lines.length;
    while (end && value.lines[end - 1] === '') end--;
    packLines(out, 'lines', value.lines.slice(0, end));
  }
  if (value.history) packLines(out, 'history', value.history);
  if (value.grid || value.changes?.some(change => change.cells)) {
    out.layout = {};
    const add = (row, cells) => {
      const overlay = rowLayout(cells, value.size.cols);
      if (overlay) out.layout[row] = overlay;
    };
    if (value.grid) {
      value.grid.forEach((row, index) => add(index, row));
      delete out.grid;
    } else {
      out.changes = value.changes.map(({ row, text, cells }) => {
        if (cells) add(row, cells);
        return { row, text };
      });
    }
  }
  return out;
}

function page(value) {
  const common = {};
  if (value.entries.length > 1) {
    for (const key of ['version', 'runtimeId', 'brokerInstanceId', 'sessionId', 'generation', 'principalId']) {
      const first = value.entries[0][key];
      if (first !== undefined && value.entries.every(entry => entry[key] === first)) common[key] = first;
    }
  }
  const entries = value.entries.map(entry => {
    const out = { ...entry };
    for (const key of Object.keys(common)) delete out[key];
    if (entry.screen) out.screen = screen(entry.screen);
    return out;
  });
  return { ...value, common, entries };
}

export function compactResult(method, result) {
  switch (method) {
    case 'info': return { ...result, compact: true };
    case 'list': return result.map(session);
    case 'create':
    case 'close': return session(result);
    case 'snapshot': return screen(result);
    case 'events':
    case 'wait':
    case 'input': {
      if (result.snapshot) return { ...result, snapshot: screen(result.snapshot) };
      if (!result.event) return result;
      const { info, snapshot } = result.event;
      const event = { ...result.event, info: session(info) };
      if (snapshot) {
        event.snapshot = screen(snapshot);
        // Keep lifecycle and control-only events intact. For matching copies
        // let the event's authoritative info carry the session fields once.
        for (const key of Object.keys(info)) {
          if (JSON.stringify(info[key]) === JSON.stringify(snapshot[key])) delete event.snapshot[key];
        }
      }
      return { ...result, event };
    }
    case 'logs': return page(result);
    default: return result;
  }
}

// Lean agent presentation (--compact=lean / --lean): strips static/duplicate
// metadata and redundant nested wrappers from high-frequency responses while
// preserving every safety-critical field (session/id, revision, control
// owner/generation/expiresAt, size, modes, cursor, reason, lines/lineBlocks/
// changes, lease). Use compact:false to retrieve the 100% raw JSON.
function leanControl(control) {
  const out = { owner: control.owner, generation: control.generation };
  if (control.expiresAt !== null && control.expiresAt !== undefined) out.expiresAt = control.expiresAt;
  if (control.disconnected) out.disconnected = true;
  if (control.private) out.private = true;
  return out;
}

function leanSessionMeta(value) {
  const out = session(value);
  if (out.sshConnection === 'unknown') delete out.sshConnection;
  if (out.remoteTask === 'unknown') delete out.remoteTask;
  if (!out.private) delete out.private;
  out.control = leanControl(out.control);
  return out;
}

function leanScreen(value) {
  const out = screen(value);
  delete out.createdAt;
  delete out.program;
  delete out.name;
  delete out.pid;
  if (out.sshConnection === 'unknown') delete out.sshConnection;
  if (out.remoteTask === 'unknown') delete out.remoteTask;
  if (!out.private) delete out.private;
  if (out.incremental === false) delete out.incremental;
  if (out.buffer === 'normal') delete out.buffer;
  if (out.control) out.control = leanControl(out.control);
  return out;
}

export function leanResult(method, result) {
  switch (method) {
    case 'info': return { ...result, compact: 'lean' };
    case 'list': return result.map(leanSessionMeta);
    case 'create':
    case 'close': return leanSessionMeta(result);
    case 'acquire':
      return { session: result.session, lease: result.lease, control: leanControl(result.control) };
    case 'renew':
    case 'release':
      return leanControl(result);
    case 'snapshot': return leanScreen(result);
    case 'input': {
      if (!result.snapshot) return result;
      const snap = leanScreen(result.snapshot);
      // Top-level `session` already carries `snap.id`, and `beforeRevision`
      // carries the pre-observation `receipt.revision`; hoist `snap.revision`
      // as the authoritative post-observation revision.
      delete snap.id;
      const { snapshot: _snapshot, revision: _before, ...head } = result;
      return { ...head, ...snap };
    }
    case 'wait': {
      if (!result.snapshot) return result;
      const { snapshot: _snapshot, ...head } = result;
      return { ...head, ...leanScreen(result.snapshot) };
    }
    case 'events': {
      if (result.snapshot) {
        const { snapshot: _snapshot, ...head } = result;
        return { ...head, ...leanScreen(result.snapshot) };
      }
      if (!result.event) return result;
      const { info, snapshot } = result.event;
      const event = { ...result.event, info: leanSessionMeta(info) };
      if (snapshot) {
        event.snapshot = leanScreen(snapshot);
        for (const key of Object.keys(event.info)) {
          if (JSON.stringify(event.info[key]) === JSON.stringify(event.snapshot[key])) delete event.snapshot[key];
        }
      }
      return { ...result, event };
    }
    case 'logs': return compactResult('logs', result);
    default: return result;
  }
}
