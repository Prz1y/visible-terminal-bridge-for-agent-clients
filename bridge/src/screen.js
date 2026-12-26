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

function colorCode(value, fg) {
  if (typeof value === 'number') {
    // Emit standard 16-color SGR for palette indexes 0-15 so hosts like
    // Windows Terminal preserve bold-as-bright highlighting on dark colors.
    if (value < 8) return String((fg ? 30 : 40) + value);
    if (value < 16) return String((fg ? 90 : 100) + value - 8);
    return (fg ? '38;5;' : '48;5;') + value;
  }
  const rgb = Number.parseInt(value.slice(1), 16);
  return [fg ? 38 : 48, 2, rgb >> 16 & 255, rgb >> 8 & 255, rgb & 255].join(';');
}

function render(row, cols, styled) {
  let text = '', used = 0;
  runs: for (const { cells, width, fg, bg, styles: names } of row.runs) {
    if (cols < width) break;
    if (styled) {
      const codes = [0];
      if (names) for (const name of names) codes.push(styles[name]);
      if (fg !== undefined) codes.push(colorCode(fg, true));
      if (bg !== undefined) codes.push(colorCode(bg, false));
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

// Keep soft-wrap metadata private to the cached frame. Snapshots still
// report physical rows so delta positions and cursor coordinates stay valid.
const wrappedRows = new WeakMap();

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
      const wrapped = wrappedRows.get(screen);
      let value = '';
      for (const [row, line] of screen.lines.entries()) {
        if (row && !wrapped[row]) value += '\n';
        value += line;
      }
      this.matchText = { revision, value };
    }
    const { value } = this.matchText;
    let count = 0;
    for (let at = value.indexOf(text); at !== -1; at = value.indexOf(text, at + text.length)) count++;
    return count;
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
    const wrapped = [];
    const scratch = active.getNullCell();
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
