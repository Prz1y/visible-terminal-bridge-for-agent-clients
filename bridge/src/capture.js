import { randomBytes } from 'node:crypto';
import { mkdir, open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BridgeError, requireValue } from './errors.js';
import { runtimeDirectory, verifyPath } from './ipc.js';
import { bashCommand, prepareBash, remoteCapture } from './capture-bash.js';

const tailBytes = 2048;

// Read at most a short tail, even for multi-gigabyte output. A truncated
// preview is independent of whether the persisted file is complete.
async function tail(file) {
  requireValue(await verifyPath(file, 'file', true), 'INCOMPLETE_LOG', 'A captured stream is missing.');
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const offset = Math.max(0, size - tailBytes);
    const data = Buffer.alloc(size - offset);
    const { bytesRead } = await handle.read(data, 0, data.length, offset);
    requireValue(bytesRead === data.length, 'INCOMPLETE_LOG', 'The captured file changed during the read.');
    let start = 0;
    if (offset) while (start < data.length && (data[start] & 0xc0) === 0x80) start++;
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(data.subarray(start), { stream: true });
    return { text, truncated: offset > 0 };
  } finally {
    await handle.close();
  }
}

async function readReceipt(directory) {
  const file = path.join(directory, 'status.json');
  if (!await verifyPath(file, 'file', true)) return;
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    requireValue(size <= 16384, 'INVALID_RECEIPT', 'Command status is too large.');
    const data = Buffer.alloc(size);
    const { bytesRead } = await handle.read(data, 0, size, 0);
    requireValue(bytesRead === size, 'INVALID_RECEIPT', 'The command status changed during the read.');
    const { exitCode, succeeded, pipeline, complete } = JSON.parse(data.toString('utf8'));
    requireValue((Number.isSafeInteger(exitCode) || exitCode === null) &&
      (succeeded === undefined || typeof succeeded === 'boolean') && typeof complete === 'boolean',
    'INVALID_RECEIPT', 'No confirmed command status.');
    if (pipeline !== undefined) requireValue(Array.isArray(pipeline) && pipeline.every(Number.isSafeInteger),
      'INVALID_RECEIPT', 'Invalid pipeline status.');
    if (exitCode === null && succeeded === undefined) return { logsComplete: complete };
    return {
      state: 'completed', exitCode, succeeded: succeeded ?? exitCode === 0,
      ...(pipeline?.length > 1 && { pipeline }), logsComplete: complete,
    };
  } finally {
    await handle.close();
  }
}

async function collect(result, directory, remote, interrupted) {
  let logError;
  const failed = error => { logError ??= error instanceof BridgeError ? error.code : 'INCOMPLETE_LOG'; };
  await verifyPath(directory, 'directory');
  if (remote) {
    try {
      await remote.collect();
    } catch (error) {
      failed(error);
    }
  }
  if (interrupted()) return;
  try {
    const status = await readReceipt(directory);
    if (status) Object.assign(result, status);
    else if (result.reason === 'matched') failed(new BridgeError('INVALID_RECEIPT', 'Missing command status.'));
  } catch (error) {
    failed(error);
  }
  for (const name of ['stdout', 'stderr']) {
    try {
      const preview = await tail(path.join(directory, name));
      result[name] = preview.text;
      (result.truncated ??= {})[name] = preview.truncated;
    } catch (error) {
      result[name] = null;
      failed(error);
    }
  }
  if (logError) {
    result.logsComplete = false;
    result.logError = logError;
  }
  if (remote && result.logsComplete && !interrupted()) {
    try {
      await remote.cleanup(true);
    } catch {
      result.cleanupPending = remote.directory;
    }
  }
}

export async function captureCommand(client, input, { capture, timeoutMs, signal, program, interrupted }) {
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
  const result = { session, operationId, state: 'unknown', exitCode: null, capture: 'separate',
    logs: directory, logsComplete: false };
  let pending = false, remote;
  try {
    let command;
    if (capture === 'bash' || remoteBash) {
      await prepareBash(directory);
      if (remoteBash) remote = await remoteCapture(directory, signal);
      command = bashCommand(line, remote?.directory ?? directory, marker);
    } else {
      const { windowsCommand } = await import('./capture-windows.js');
      command = await windowsCommand(capture, line, directory, marker);
      await writeFile(path.join(directory, 'ready'), '', { mode: 0o600, flag: 'wx' });
    }
    requireValue(!signal?.aborted && !interrupted(), 'DISCONNECTED', 'Control changed or cancelled before submission.');
    pending = true;
    const observe = { text: 'VTB' + marker, timeoutMs };
    if (client.hello.capabilities.includes('input.settleQuietMs')) observe.settleQuietMs = 120;
    const receipt = await client.request('input', {
      ...input, line: command, observe,
    }, timeoutMs + 3000);
    result.submitted = true;
    result.beforeRevision = receipt.beforeRevision;
    result.revision = receipt.snapshot.revision;
    result.reason = receipt.reason;
    if (receipt.settled !== undefined) result.settled = receipt.settled;
    if (receipt.snapshot.control.generation !== input.generation || receipt.snapshot.private ||
        receipt.snapshot.control.owner !== 'agent' ||
        receipt.snapshot.control.principalId !== client.hello.access.principalId || interrupted()) {
      result.reason = 'handoff';
      delete result.logs;
    } else {
      if (receipt.settled) {
        const line = receipt.snapshot.lines[receipt.snapshot.cursor.row];
        if (line) result.cursorLine = line;
      }
      try {
        await collect(result, directory, remote, interrupted);
      } catch (error) {
        result.logsComplete = false;
        result.logError = error instanceof BridgeError ? error.code : 'INCOMPLETE_LOG';
      }
    }
    if (remote && !result.logsComplete && result.logs) result.cleanupPending = remote.directory;
    return result;
  } catch (error) {
    const unknown = pending && ['DISCONNECTED', 'REQUEST_TIMEOUT', 'STATE_UNKNOWN', 'PRIVATE_SESSION', 'STALE_INSTANCE'].includes(error.code);
    if (unknown) {
      if (!client.peer.socket.destroyed && !client.timedOut && !signal?.aborted) {
        const status = await client.request('operation-status', { session, operationId, conversationId: input.conversationId }).catch(() => {});
        if (status?.state === 'submitted') result.submitted = true;
      }
      if (error.code === 'PRIVATE_SESSION' || interrupted()) delete result.logs;
      return { ...result, reason: error.code, ...(remote && result.logs && { cleanupPending: remote.directory }) };
    }
    if (remote) await remote.cleanup(false).catch(() => {});
    throw error;
  }
}
