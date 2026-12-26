import { execFile, spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BridgeError } from './errors.js';
import { cliPath, runtimeDirectory } from './ipc.js';
import { identity } from './ownership.js';

const exec = promisify(execFile);
const helper = fileURLToPath(new URL('./windows-focus.ps1', import.meta.url));

// A Store execution alias is an app reparse point. stat/exists may report
// EACCES even though Windows can launch it. Inspect the entry itself.
function isLauncher(file) {
  try {
    const entry = lstatSync(file);
    return entry.isFile() || entry.isSymbolicLink();
  } catch {
    return false;
  }
}

export function resolveWindowsTerminal({ env = process.env, exists = isLauncher } = {}) {
  const absolute = value => /^[a-z]:[\\/]/i.test(value);
  const override = env.VTB_WT_PATH?.trim();
  if (override !== undefined) {
    if (absolute(override) && path.win32.basename(override).toLowerCase() === 'wt.exe' && exists(override)) return override;
    throw new BridgeError('LAUNCH_FAILED', 'Set VTB_WT_PATH to an absolute path to wt.exe.');
  }
  if (env.LOCALAPPDATA && absolute(env.LOCALAPPDATA)) {
    const store = path.win32.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe');
    if (exists(store)) return store;
  }
  // Never consult the launcher's working directory or spawn a lookup tool.
  for (const raw of (env.PATH || env.Path || '').split(';')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!absolute(dir)) continue;
    const candidate = path.win32.join(dir, 'wt.exe');
    if (exists(candidate)) return candidate;
  }
  throw new BridgeError('LAUNCH_FAILED', 'Windows Terminal (wt.exe) was not found.');
}

export function launch(view, fail) {
  if (process.platform !== 'win32') return fail('UNSUPPORTED_HOST');
  let wt;
  try {
    wt = resolveWindowsTerminal();
  } catch {
    return fail('LAUNCH_FAILED');
  }
  // Target only our own named window. Never send new-tab to whichever
  // terminal happens to be active. WT parses semicolons as command separators.
  if ([wt, process.execPath, cliPath, runtimeDirectory].some(value => value.includes(';'))) {
    return fail('UNSUPPORTED_PATH');
  }
  const title = `VTB ${view.session.id.slice(0, 8)} ${view.viewId}${view.readOnly ? ' [read only]' : ''}`;
  view.title = title;
  const launcher = spawn(wt, [
    '-w', view.windowId, 'new-tab', '--title', title, '--suppressApplicationTitle',
    process.execPath, cliPath, 'attach', view.session.id, '--view-id', view.viewId, '--runtime-dir', runtimeDirectory,
    '--broker-instance', identity.brokerInstanceId, ...(view.observer ? ['--read-only'] : []),
  ], { stdio: 'ignore' });
  launcher.once('error', () => fail('LAUNCH_FAILED'));
  launcher.once('exit', code => { if (code !== 0) fail('LAUNCH_FAILED'); });
  launcher.unref();
}

// Bind once by the unique initial title, then address the actual HWND + WT
// process and UI Automation tab identity even if the displayed title changes.
export async function windowOperation(view, focus = false) {
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-File', helper];
  if (focus) {
    const { hwnd, pid, tabId } = view.identity ?? {};
    if (!hwnd || !pid) return { focused: false, reason: 'window-unavailable' };
    if (!tabId) return { focused: false, reason: 'tab-selection-unsupported' };
    args.push('-WindowHandle', String(hwnd), '-WindowPid', String(pid), '-TabId', tabId, '-Focus');
  } else {
    args.push('-Title', view.title);
  }
  try {
    const { stdout } = await exec(powershell, args, { windowsHide: true, timeout: 8000 });
    return JSON.parse(stdout);
  } catch {
    return { focused: false, reason: 'focus-unavailable' };
  }
}
