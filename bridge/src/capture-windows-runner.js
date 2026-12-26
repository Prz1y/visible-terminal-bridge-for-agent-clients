// One foreground child of the interactive Windows shell. Read the two pipes
// concurrently, forwarding their text to the original console and saving UTF-8
// files before publishing the process status. No new window or shell policy.
import { spawn } from 'node:child_process';
import { open, access, writeFile } from 'node:fs/promises';
import path from 'node:path';

const [directory, marker, encoded] = process.argv.slice(2);

// If the view disconnects, callback errors are handled by each display write.
// The accompanying stream error events must not terminate the capture runner
// while its child still owns the foreground job.
for (const visible of [process.stdout, process.stderr]) visible.on('error', () => {});

function display(stream, text) {
  return new Promise((resolve, reject) => {
    stream.write(text, 'utf8', error => error ? reject(error) : resolve());
  });
}

async function copy(source, file, visible, encoding) {
  const decoder = new TextDecoder(encoding, { ignoreBOM: true });
  const validator = new TextDecoder(encoding, { fatal: true });
  let valid = true, saved = true;
  const forward = async text => {
    if (!text) return;
    // A failed sink must not stop reading its pipe and deadlock the child.
    if (saved) {
      try { await file.writeFile(text, 'utf8'); } catch { saved = false; }
    }
    await display(visible, text).catch(() => {});
  };
  try {
    for await (const chunk of source) {
      if (valid) try { validator.decode(chunk, { stream: true }); } catch { valid = false; }
      await forward(decoder.decode(chunk, { stream: true }));
    }
    if (valid) try { validator.decode(); } catch { valid = false; }
    await forward(decoder.decode());
  } catch {
    saved = false;
  } finally {
    try { await file.close(); } catch { saved = false; }
  }
  return saved && valid;
}

async function run() {
  if (!directory || !/^[a-f0-9]{20}$/u.test(marker)) throw Error('Invalid VTB capture binding');
  await access(path.join(directory, 'ready'));
  const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  const command = typeof data.line === 'string';
  // CMD's command tail is parsed by the child only, with its inherited cwd
  // and environment. /s strips precisely the outer pair of quotes. The
  // child's process exit code cannot be shadowed by an environment variable.
  const executable = command ? path.join(process.env.SystemRoot, 'System32', 'cmd.exe') : data.file;
  const args = command ? ['/d', data.unicode ? '/u' : '/a', '/s', '/e:on', '/v:off', '/c', '"' + data.line + '"'] : data.args;
  const encoding = command && data.unicode ? 'utf-16le' : 'utf-8';
  const stdout = await open(path.join(directory, 'stdout'), 'wx', 0o600);
  let stderr;
  try {
    stderr = await open(path.join(directory, 'stderr'), 'wx', 0o600);
  } catch (error) {
    await stdout.close();
    throw error;
  }
  if (command) await display(process.stdout, data.line + '\n').catch(() => {});
  let child;
  try {
    // Keep the inherited console attached. A user interrupt reaches the
    // child as an ordinary console control event even though output is piped.
    child = spawn(executable, args, { stdio: ['inherit', 'pipe', 'pipe'], windowsVerbatimArguments: command });
  } catch (error) {
    // Synchronous spawn errors should also have their own receipt and logs.
    await stdout.close();
    const message = error.message + '\n';
    await stderr.writeFile(message, 'utf8');
    await stderr.close();
    await display(process.stderr, message).catch(() => {});
    await writeFile(path.join(directory, 'status.json'), JSON.stringify({ exitCode: null, succeeded: false, complete: true }),
      { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await display(process.stdout, '\nVTB' + marker + '\n');
    process.exitCode = 1;
    return;
  }
  let failure, started = false;
  child.once('spawn', () => { started = true; });
  child.on('error', error => { if (!started) failure = error; });
  // The foreground process receives its own ordinary console control event.
  // Keep the capture runner attached and draining until the child actually
  // exits, including programs that choose to handle or ignore Ctrl+C.
  const interrupt = () => {};
  process.on('SIGINT', interrupt);
  process.on('SIGBREAK', interrupt);
  const ended = new Promise(resolve => child.once('close', code => resolve(code)));
  // Spawn can fail before producing any data. Save the failure message on
  // stderr and don't mistake a previous exit code for this invocation's.
  async function* errors() {
    yield* child.stderr;
    await ended;
    if (failure) yield Buffer.from(failure.message + '\n', encoding);
  }
  try {
    const [exitCode, outComplete, errComplete] = await Promise.all([
      ended, copy(child.stdout, stdout, process.stdout, encoding), copy(errors(), stderr, process.stderr, encoding),
    ]);
    const status = { exitCode: failure ? null : exitCode, succeeded: !failure && exitCode === 0, complete: outComplete && errComplete };
    if (!status.complete) await display(process.stderr, '\nVTB capture: an output stream could not be saved as complete text.\n').catch(() => {});
    await writeFile(path.join(directory, 'status.json'), JSON.stringify(status), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await display(process.stdout, '\nVTB' + marker + '\n');
    process.exitCode = failure || exitCode === null ? 1 : exitCode;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGBREAK', interrupt);
  }
}

await run().catch(error => {
  console.error('VTB capture:', error.message);
  process.exitCode = 1;
});
