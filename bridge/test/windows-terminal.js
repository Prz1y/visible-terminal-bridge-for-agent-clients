// Headless unit tests for Windows Terminal (wt.exe) discovery.
import assert from 'node:assert/strict';
import { resolveWindowsTerminal } from '../src/windows-terminal.js';

const store = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe';
const portable = 'C:\\Tools\\WindowsTerminal\\wt.exe';
const custom = 'D:\\Custom\\wt.exe';

// 1. Explicit VTB_WT_PATH takes priority when present.
{
  const found = new Set([custom, store, portable]);
  assert.equal(
    resolveWindowsTerminal({
      env: { VTB_WT_PATH: custom, LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local', PATH: 'C:\\Tools\\WindowsTerminal' },
      exists: p => found.has(p),
    }),
    custom,
  );
}

// 2. Missing VTB_WT_PATH fails clearly instead of silently falling back.
{
  const found = new Set([store, portable]);
  assert.throws(
    () => resolveWindowsTerminal({
      env: { VTB_WT_PATH: custom, LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local', PATH: 'C:\\Tools\\WindowsTerminal' },
      exists: p => found.has(p),
    }),
    error => error.code === 'LAUNCH_FAILED' && error.message.includes('VTB_WT_PATH'),
  );
}

// 3. Store WindowsApps alias is preferred over PATH when VTB_WT_PATH is unset.
{
  const found = new Set([store, portable]);
  assert.equal(
    resolveWindowsTerminal({
      env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local', PATH: 'C:\\Tools\\WindowsTerminal' },
      exists: p => found.has(p),
    }),
    store,
  );
}

// 4. Non-Store wt.exe in PATH (including quoted entries) is discovered when Store alias is absent.
{
  const found = new Set([portable]);
  assert.equal(
    resolveWindowsTerminal({
      env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local', PATH: 'C:\\Missing;"C:\\Tools\\WindowsTerminal";' },
      exists: p => found.has(p),
    }),
    portable,
  );
}

// Relative and drive-relative search entries could launch a local lookalike.
for (const entry of ['', '.', '..', 'tools', 'C:tools', '\\tools', '"."']) {
  assert.throws(() => resolveWindowsTerminal({
    env: { PATH: entry }, exists: () => true,
  }), error => error.code === 'LAUNCH_FAILED');
}
for (const override of ['  ', '\\\\server\\share\\wt.exe', 'wt.exe', 'C:wt.exe', 'C:\\Tools\\other.exe']) {
  assert.throws(() => resolveWindowsTerminal({
    env: { VTB_WT_PATH: override, PATH: 'C:\\Tools' }, exists: () => true,
  }), error => error.code === 'LAUNCH_FAILED');
}
assert.throws(() => resolveWindowsTerminal({
  env: { PATH: 'C:\\Empty' }, exists: () => false,
}), error => error.code === 'LAUNCH_FAILED');

console.log('PASS Windows Terminal alias, explicit path, absolute PATH entries and failure handling');
