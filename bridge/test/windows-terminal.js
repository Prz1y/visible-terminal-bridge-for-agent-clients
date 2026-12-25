// Headless unit tests for Windows Terminal (wt.exe) discovery.
import assert from 'node:assert/strict';
import { resolveWindowsTerminal } from '../src/windows-terminal.js';

const store = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe';
const portable = 'C:\\Tools\\WindowsTerminal\\wt.exe';
const custom = 'D:\\Custom\\wt.exe';
const wherePath = 'E:\\Scoop\\shims\\wt.exe';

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

// 5. Fallback where lookup resolves wt.exe when Store and PATH scan do not match.
{
  const found = new Set([wherePath]);
  assert.equal(
    resolveWindowsTerminal({
      env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local', PATH: '' },
      exists: p => found.has(p),
      where: () => [wherePath],
    }),
    wherePath,
  );
}

// 6. Clear error when no wt.exe exists anywhere.
{
  assert.throws(
    () => resolveWindowsTerminal({
      env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local', PATH: 'C:\\Empty' },
      exists: () => false,
      where: () => [],
    }),
    error => error.code === 'LAUNCH_FAILED' && error.message.includes('wt.exe'),
  );
}

console.log('PASS Windows Terminal discovery: env override, Store alias, PATH scan, where fallback and missing error');
