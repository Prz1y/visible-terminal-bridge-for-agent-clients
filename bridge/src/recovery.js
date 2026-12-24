// Only the Windows helper that already owns the live ConPTY handle can
// promote it. Never reopen a shell from a PID, command line or disk record.
import { spawn } from 'node:child_process';
import { lstat, mkdir, readdir, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BridgeError, requireValue } from './errors.js';
import { protocol, uuid } from './protocol.js';

const prefix = 'recovery-';
export let retained = null;

export function recoveryWindow(value = process.env.VTB_RECOVERY_MS) {
  if (value === undefined || value === '0') return 0;
  requireValue(process.platform === 'win32' && /^\d+$/.test(value) &&
    Number(value) >= 30000 && Number(value) <= 3600000,
  'INVALID_LIMIT', 'VTB_RECOVERY_MS must be 0 or a Windows grace period of 30000 to 3600000 ms.');
  return Number(value);
}

export async function keepTerminal(terminal, policy, ended, terminate, ownerLostAt) {
  const { root, session, brokerInstanceId, ownerPid, milliseconds } = policy;
  requireValue(process.platform === 'win32' && path.isAbsolute(root) && uuid.safeParse(session).success &&
    uuid.safeParse(brokerInstanceId).success && Number.isSafeInteger(ownerPid) && ownerPid > 0 &&
    recoveryWindow(String(milliseconds)) > 0, 'INVALID_RECOVERY', 'Invalid owner-loss policy.');
  // Promotion stays in this helper process. Only publish the UTC estimate.
  const deadline = ownerLostAt + milliseconds;
  const claimBy = Date.now() + Math.ceil(deadline - performance.now());
  const available = () => !ended() && performance.now() < deadline;
  // A broken stdout pipe is insufficient evidence of a broker crash.
  for (let i = 0; i < 20; i++) {
    if (!available()) throw new Error('The recovery window ended.');
    try { process.kill(ownerPid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') {
        requireValue((await lstat(root)).isDirectory(), 'UNSAFE_RUNTIME', 'The runtime directory changed.');
        const runtime = path.join(root, prefix + session);
        // No existing directory, grant, binding or registration may be adopted.
        if (!available()) throw new Error('The recovery window ended.');
        await mkdir(runtime, { mode: 0o700 });
        if (!available()) {
          await rmdir(runtime);
          throw new Error('The recovery window ended.');
        }
        // Resolve the new endpoint before importing IPC, access or ownership.
        process.env.VTB_RUNTIME_DIR = runtime;
        retained = { terminal, ended, terminate, deadline, claimBy, sourceSession: session, sourceInstance: brokerInstanceId };
        await import('./broker.js');
        return;
      }
      throw error;
    }
    await delay(100);
  }
  throw new Error('The original broker may still own the PTY.');
}

// Discovery is local-operator only. Never execute a path or an argument
// supplied by a registration file. Derive both from the trusted installation.
export async function recover(sourceSession) {
  const { requireLocalOperator, runtimeDirectory, verifyPath, readJSON, processGone, cliPath } = await import('./ipc.js');
  requireLocalOperator();
  requireValue(process.platform === 'win32', 'UNSUPPORTED_HOST', 'Live PTY recovery requires Windows.');
  requireValue(sourceSession === undefined || uuid.safeParse(sourceSession).success,
    'INVALID_ARGUMENTS', 'Use the original session UUID from recover.');
  const candidates = [];
  const pin = process.env.VTB_BROKER_INSTANCE_ID;
  if (await verifyPath(runtimeDirectory, 'directory', true)) {
    for (const entry of await readdir(runtimeDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      const old = entry.name.slice(prefix.length);
      if (!uuid.safeParse(old).success || (sourceSession && old !== sourceSession)) continue;
      const dir = path.join(runtimeDirectory, entry.name);
      const file = path.join(dir, 'broker.json');
      if (!await verifyPath(dir, 'directory', true) || !await verifyPath(file, 'file', true)) continue;
      const record = await readJSON(file, true);
      const item = record?.recovery;
      if (!item || item.sourceSession !== old || record.protocol !== protocol ||
          !uuid.safeParse(record.brokerInstanceId).success || !uuid.safeParse(item.sourceInstance).success ||
          !uuid.safeParse(item.session).success || !Number.isSafeInteger(record.pid) || record.pid < 1 ||
          !Number.isSafeInteger(item.pid) || item.pid < 1 || !Number.isSafeInteger(item.claimBy) ||
          !Number.isFinite(new Date(item.claimBy).getTime()) ||
          (pin && pin !== item.sourceInstance) || processGone(record.pid) || processGone(item.pid)) continue;
      candidates.push({ sourceSession: old, sourceInstance: item.sourceInstance, pid: item.pid,
        runtimeDirectory: dir, brokerInstanceId: record.brokerInstanceId,
        session: item.session, claimBy: new Date(item.claimBy).toISOString() });
    }
  }
  if (!sourceSession) {
    console.log(JSON.stringify(candidates));
    return;
  }
  const item = candidates[0];
  requireValue(item, 'RECOVERY_UNAVAILABLE', 'No live recovery candidate. Check recover and the selected runtime.');
  requireValue(process.stdin.isTTY && process.stdout.isTTY, 'TERMINAL_REQUIRED', 'Run recover UUID in a real terminal.');
  console.error('Private recovery. Previous screen and pending input are unknown. Do not press Enter blindly.');
  // The normal client verifies the ACL, endpoint, credential and pinned
  // instance, then requests the exact new session. It never auto-starts.
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, 'attach', item.session], {
      stdio: 'inherit', env: { ...process.env, VTB_RUNTIME_DIR: item.runtimeDirectory,
        VTB_BROKER_INSTANCE_ID: item.brokerInstanceId },
    });
    child.once('error', () => reject(new BridgeError('RECOVERY_UNAVAILABLE', 'Could not open the recovery viewer.')));
    child.once('exit', status => resolve(status ?? 1));
  });
  process.exitCode = code;
}
