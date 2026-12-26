import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BridgeError, requireValue } from './errors.js';
import { runtimeDirectory, verifyPath } from './ipc.js';
import { bashCommand, remoteCapture } from './capture-bash.js';

const tailBytes = 2048;

// Read at most a short tail, even for multi-gigabyte output. A truncated
// preview is independent of whether the persisted file is complete.
async function tail(file) {
  await verifyPath(file, 'file');
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const offset = Math.max(0, size - tailBytes);
    const data = Buffer.alloc(size - offset);
    const { bytesRead } = await handle.read(data, 0, data.length, offset);
    requireValue(bytesRead === data.length, 'INCOMPLETE_LOG', 'The captured file changed during the read.');
    let start = 0;
    if (offset) while ((data[start] & 0xc0) === 0x80) start++;
    return { text: data.toString('utf8', start), truncated: offset > 0 };
  } finally {
    await handle.close();
  }
}

async function readReceipt(directory) {
  const file = path.join(directory, 'status.json');
  await verifyPath(file, 'file');
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const { exitCode, succeeded, pipeline, complete } = raw;
  requireValue(Number.isSafeInteger(exitCode) || (exitCode === null && typeof succeeded === 'boolean'),
    'INVALID_RECEIPT', 'No confirmed command status.');
  if (pipeline) requireValue(Array.isArray(pipeline) && pipeline.every(Number.isSafeInteger),
    'INVALID_RECEIPT', 'Invalid pipeline status.');
  return {
    state: 'completed', exitCode, succeeded: succeeded ?? exitCode === 0,
    ...(pipeline?.length > 1 && { pipeline }), logsComplete: complete === true,
  };
}

async function collect(result, directory, remote) {
  if (remote) await remote.collect();
  Object.assign(result, await readReceipt(directory));
  const [stdout, stderr] = await Promise.all(['stdout', 'stderr'].map(name => tail(path.join(directory, name))));
  result.stdout = stdout.text;
  result.stderr = stderr.text;
  result.truncated = { stdout: stdout.truncated, stderr: stderr.truncated };
  if (remote && result.logsComplete) {
    try {
      await remote.cleanup(true);
    } catch {
      result.cleanupPending = remote.directory;
    }
  }
}

export async function captureCommand(client, input, { capture, timeoutMs, signal, program }) {
  const { session, operationId, line } = input;
  const shell = path.basename(program).toLowerCase().replace(/\.exe$/, '');
  const remoteBash = capture === 'ssh-bash';
  const local = capture === 'powershell' ? ['pwsh', 'powershell'].includes(shell) : capture === shell;
  requireValue(remoteBash || local && ['bash', 'cmd', 'powershell'].includes(capture),
    'CAPTURE_UNAVAILABLE', 'Choose the launched local shell, or ssh-bash for a confirmed remote Bash prompt.');
  requireValue(client.hello.access.permissions.includes('history'), 'FORBIDDEN', 'Capturing logs requires history access.');
  requireValue(client.hello.capabilities.includes('wait.fresh'), 'CAPABILITY_UNAVAILABLE', 'Fresh marker observation required.');
  const directory = path.join(runtimeDirectory, 'command-' + session.toLowerCase() + '-' + operationId.toLowerCase());
  await verifyPath(runtimeDirectory, 'directory');
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new BridgeError('OPERATION_CONFLICT', 'This capture was already attempted. Inspect its logs and input status.');
    throw new BridgeError('CAPTURE_UNAVAILABLE', 'Could not reserve local command log storage.');
  }
  const marker = randomBytes(10).toString('hex');
  const remote = remoteBash ? await remoteCapture(directory, signal) : undefined;
  const result = { session, operationId, state: 'unknown', exitCode: null, capture: 'separate',
    logs: directory, logsComplete: false };
  let pending = false;
  try {
    if (!remote) await writeFile(path.join(directory, 'ready'), '', { mode: 0o600, flag: 'wx' });
    const command = capture === 'bash' || remoteBash ? bashCommand(line, remote?.directory ?? directory, marker) :
      await (await import('./capture-windows.js')).windowsCommand(capture, line, directory, marker);
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
    pending = true;
    const receipt = await client.request('input', {
      ...input, line: command, observe: { text: 'VTB' + marker, timeoutMs },
    }, timeoutMs + 3000);
    result.submitted = true;
    result.beforeRevision = receipt.beforeRevision;
    result.revision = receipt.snapshot.revision;
    result.reason = receipt.reason;
    if (receipt.snapshot.control.generation !== input.generation || receipt.snapshot.private) {
      result.reason = 'handoff';
    } else if (receipt.reason === 'matched') {
      try {
        await collect(result, directory, remote);
      } catch (error) {
        result.logsComplete = false;
        result.logError = error instanceof BridgeError ? error.code : 'INCOMPLETE_LOG';
      }
    }
    if (remote && !result.logsComplete) result.cleanupPending = remote.directory;
    return result;
  } catch (error) {
    const unknown = pending && ['DISCONNECTED', 'REQUEST_TIMEOUT', 'STATE_UNKNOWN', 'PRIVATE_SESSION'].includes(error.code);
    if (unknown) {
      return { ...result, reason: error.code, ...(remote && { cleanupPending: remote.directory }) };
    }
    if (remote) await remote.cleanup(false).catch(() => {});
    throw error;
  }
}
