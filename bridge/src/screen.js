// Rows are runs of cells sharing an attribute set and display width. A cell
// is one xterm glyph (possibly multiple code points), or '' for an empty cell.
const styles = {
  bold: 1, dim: 2, italic: 3, underline: 4, blink: 5, inverse: 7,
  invisible: 8, strikethrough: 9, overline: 53,
};
const attributes = Object.keys(styles).map(name => [name, 'is' + name[0].toUpperCase() + name.slice(1)]);

function color(cell, fg) {
  const value = fg ? cell.getFgColor() : cell.getBgColor();
  if (fg ? cell.isFgRGB() : cell.isBgRGB()) return '#' + value.toString(16).padStart(6, '0');
  if (fg ? cell.isFgPalette() : cell.isBgPalette()) return value;
}

function readRow(line, cols, scratch) {
  const runs = [];
  let last, lastFlags;
  for (let col = 0; col < cols;) {
    const cell = line.getCell(col, scratch);
    // Skip only columns covered by a wide glyph. Headless can also store an
    // isolated combining mark with width zero in its own terminal column.
    const width = cell.getWidth() || 1;
    col += width;
    let fg, bg, flags = 0;
    if (!cell.isAttributeDefault()) {
      fg = color(cell, true);
      bg = color(cell, false);
      for (let i = 0; i < attributes.length; i++) if (cell[attributes[i][1]]()) flags |= 1 << i;
    }
    if (!last || last.width !== width || last.fg !== fg || last.bg !== bg || flags !== lastFlags) {
      last = { width, cells: [] };
      if (fg !== undefined) last.fg = fg;
      if (bg !== undefined) last.bg = bg;
      if (flags) last.styles = attributes.filter((_, i) => flags & 1 << i).map(([name]) => name);
      lastFlags = flags;
      runs.push(last);
    }
    last.cells.push(cell.getChars());
  }
  return { wrapped: line.isWrapped, runs };
}

// Use the same column traversal and trailing-empty rule as plainLine. Xterm's
// trimRight can omit a trailing standalone combining mark with width zero.
export function textLine(line, scratch) {
  for (let col = line.length - 1; col >= 0; col--) {
    const cell = line.getCell(col, scratch);
    if (cell.getChars()) return line.translateToString(false, 0, col + (cell.getWidth() || 1));
  }
  return '';
}

function colorCode(value, prefix) {
  if (typeof value === 'number') return prefix + ';5;' + value;
  const rgb = Number.parseInt(value.slice(1), 16);
  return [prefix, 2, rgb >> 16 & 255, rgb >> 8 & 255, rgb & 255].join(';');
}

function render(row, cols, styled) {
  let text = '', used = 0;
  runs: for (const { cells, width, fg, bg, styles: names } of row.runs) {
    if (cols < width) break;
    if (styled) {
      const codes = [0];
      if (names) for (const name of names) codes.push(styles[name]);
      if (fg !== undefined) codes.push(colorCode(fg, 38));
      if (bg !== undefined) codes.push(colorCode(bg, 48));
      text += '\x1b[' + codes.join(';') + 'm';
    }
    for (const cell of cells) {
      if (cols < width) break runs;
      text += styled ? (cell || ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '\ufffd') : cell || ' ';
      if (cell) used = text.length;
      cols -= width;
    }
  }
  return styled ? text + '\x1b[0m' : text.slice(0, used);
}

export function plainLine(row, cols = Infinity) {
  return render(row, cols, false);
}

// Only emit locally generated SGR. Never forward raw program queries.
export function styledLine(row, cols = Infinity) {
  return render(row, cols, true);
}

const wrappedRows = new WeakMap();

export function joinLogicalLines(lines, wrapped) {
  let text = '';
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && !wrapped?.[i]) text += '\n';
    text += lines[i];
  }
  return text;
}

export function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) count++;
  return count;
}

export class ScreenState {
  constructor(terminal) {
    this.terminal = terminal;
    this.cache = new Map();
    this.visible = true;
    this.sgrMouse = false;
    terminal.buffer.onBufferChange(() => this.clear());
    // Headless 6 exposes tracking but not mouse encoding or cursor visibility.
    // Observe its parsed mode changes and let the default handlers run.
    for (const final of ['h', 'l']) {
      terminal.parser.registerCsiHandler({ prefix: '?', final }, params => {
        for (const param of params) {
          if (param === 25) this.visible = final === 'h';
          if (param === 1006 || param === 1016) this.sgrMouse = param === 1006 && final === 'h';
        }
        return false;
      });
    }
    terminal.parser.registerCsiHandler({ intermediates: '!', final: 'p' }, () => {
      this.visible = true;
      return false;
    });
    terminal.parser.registerEscHandler({ final: 'c' }, () => {
      this.visible = true;
      this.sgrMouse = false;
      this.clear();
      return false;
    });
  }

  clear() {
    this.cache.clear();
    this.matchText = undefined;
  }

  matchCount(revision, text, cachedOnly = false) {
    // Share one transient string among waiters without evicting a client
    // snapshot for each chunk of PTY output.
    if (this.matchText?.revision !== revision) {
      const screen = this.cache.get(revision) ?? (!cachedOnly && this.read(revision, false, false));
      if (!screen) return undefined;
      this.matchText = { revision, value: joinLogicalLines(screen.lines, wrappedRows.get(screen)) };
    }
    return countOccurrences(this.matchText.value, text);
  }

  countFromLine(startLine, text) {
    const { active } = this.terminal.buffer;
    const scratch = active.getNullCell();
    const lines = [];
    const wrapped = [];
    for (let i = Math.max(0, startLine); i < active.length; i++) {
      const line = active.getLine(i);
      if (!line) continue;
      lines.push(textLine(line, scratch));
      wrapped.push(Boolean(line.isWrapped));
    }
    return countOccurrences(joinLogicalLines(lines, wrapped), text);
  }

  createAnchor(text) {
    const { active } = this.terminal.buffer;
    if (active.type !== 'normal') return null;
    let start = active.baseY + active.cursorY;
    while (start > 0 && active.getLine(start)?.isWrapped) start--;
    const marker = this.terminal.registerMarker(start - (active.baseY + active.cursorY));
    if (!marker) return null;
    return { marker, baseline: this.countFromLine(marker.line, text) };
  }

  matchCountAfterAnchor(anchor, revision, text) {
    const { active } = this.terminal.buffer;
    if (anchor?.marker) {
      if (active.type === 'normal' && !anchor.marker.isDisposed && anchor.marker.line >= 0) {
        return { anchored: true, evicted: false, count: this.countFromLine(anchor.marker.line, text) };
      }
      // The anchored line scrolled past scrollback, was cleared, or switched to alternate buffer.
      return { anchored: false, evicted: true, count: this.matchCount(revision, text) };
    }
    return { anchored: false, evicted: false, count: this.matchCount(revision, text) };
  }

  read(revision, structured, retain = true) {
    const cached = this.cache.get(revision);
    if (cached && (!structured || cached.grid)) return cached;
    const { buffer: { active }, modes, rows, cols } = this.terminal;
    const screen = {
      revision, buffer: active.type,
      cursor: { col: active.cursorX, row: active.cursorY, visible: this.visible },
      modes: {
        applicationCursorKeys: modes.applicationCursorKeysMode,
        applicationKeypad: modes.applicationKeypadMode,
        bracketedPaste: modes.bracketedPasteMode,
        sendFocus: modes.sendFocusMode,
        mouseTracking: modes.mouseTrackingMode,
        sgrMouse: this.sgrMouse,
      },
      lines: [],
    };
    if (structured) screen.grid = [];
    const scratch = active.getNullCell();
    const wrapped = [];
    for (let row = 0; row < rows; row++) {
      const line = active.getLine(active.baseY + row);
      wrapped.push(Boolean(line.isWrapped));
      if (structured) {
        const parsed = readRow(line, cols, scratch);
        screen.grid.push(parsed);
        screen.lines.push(plainLine(parsed));
      } else {
        screen.lines.push(textLine(line, scratch));
      }
    }
    wrappedRows.set(screen, wrapped);
    if (!retain) return screen;
    this.cache.set(revision, screen);
    // A maximally sized terminal retains fewer historical frames.
    const limit = Math.min(32, Math.floor(1000000 / (rows * cols)));
    while (this.cache.size > limit) this.cache.delete(this.cache.keys().next().value);
    return screen;
  }

  snapshot(revision, { since, structured = false, history = 0, preferDelta = false } = {}) {
    const previous = this.cache.get(since);
    const { grid, lines, ...meta } = this.read(revision, structured);
    if (previous && history === 0 && (!structured || previous.grid)) {
      const diff = offset => {
        const changes = [];
        for (let row = 0; row < lines.length; row++) {
          const from = row + offset;
          if (previous.lines[from] === lines[row] && (!structured || grid[row] === previous.grid[from] ||
            JSON.stringify(grid[row]) === JSON.stringify(previous.grid[from]))) continue;
          const change = { row, text: lines[row] };
          if (structured) change.cells = grid[row];
          changes.push(change);
        }
        return changes;
      };
      const patch = { ...meta, incremental: true, baseRevision: since, changes: diff(0) };
      if (!preferDelta || !patch.changes.length) return patch;
      // Try a shifted base for scrolling output, comparing *every* row and
      // its attributes. An ambiguous anchor can only cost space, never
      // omit data. All newly exposed rows are sent, including blank ones.
      if (patch.changes.length > 1) {
        const first = lines.findIndex(line => line.length);
        const offset = first < 0 ? 0 : previous.lines.indexOf(lines[first], first + 1) - first;
        if (offset > 0) {
          const shifted = diff(offset);
          if (shifted.length < patch.changes.length) {
            patch.scrollUp = offset;
            patch.changes = shifted;
          }
        }
      }
      if (structured || JSON.stringify(patch.changes).length + 32 < JSON.stringify(lines).length) return patch;
    }
    const full = { ...meta, lines, incremental: false };
    if (structured) full.grid = grid;
    if (history) {
      const { active } = this.terminal.buffer;
      const first = Math.max(0, active.baseY - history);
      const scratch = active.getNullCell();
      full.history = Array.from({ length: active.baseY - first }, (_, i) =>
        textLine(active.getLine(first + i), scratch));
    }
    return full;
  }
}
