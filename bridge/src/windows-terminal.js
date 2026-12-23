import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cliPath, runtimeDirectory } from './ipc.js';
import { identity } from './ownership.js';

const exec = promisify(execFile);
const helper = fileURLToPath(new URL('./windows-focus.ps1', import.meta.url));

export function launch(view, fail) {
  if (process.platform !== 'win32') return fail('UNSUPPORTED_HOST');
  // Target only our own named window. Never send new-tab to whichever
  // terminal happens to be active. WT parses semicolons as command separators.
  if ([process.execPath, cliPath, runtimeDirectory].some(value => value.includes(';'))) {
    return fail('UNSUPPORTED_PATH');
  }
  if (!process.env.LOCALAPPDATA) return fail('LAUNCH_FAILED');
  const wt = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe');
  const title = `VTB ${view.session.id.slice(0, 8)} ${view.viewId}${view.readOnly ? ' [read only]' : ''}`;
  view.title = title;
  const launcher = spawn(wt, [
    '-w', view.windowId, 'new-tab', '--title', title, '--suppressApplicationTitle',
    process.execPath, cliPath, 'attach', view.session.id, '--view-id', view.viewId, '--runtime-dir', runtimeDirectory,
    '--broker-instance', identity.brokerInstanceId, ...(view.readOnly ? ['--read-only'] : []),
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
    const { stdout } = await exec(powershell, args, { windowsHide: true, timeout: 5000 });
    return JSON.parse(stdout);
  } catch {
    return { focused: false, reason: 'focus-unavailable' };
  }
}
