// A Bash capture is one guarded input in the existing shell. tee forwards
// both streams to the shared terminal while retaining the original bytes.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BridgeError, requireValue } from './errors.js';
import { sshOptions } from './ssh.js';

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

// Reuse a fixed, reviewed helper rather than filling the user's screen and
// scrollback with shell code on every command. It contains no input or secrets.
export async function prepareBash(directory) {
  const source = await readFile(new URL('./capture.bash', import.meta.url), 'utf8');
  await writeFile(path.join(directory, 'capture.bash'), source.replaceAll('\r\n', '\n'), { mode: 0o600, flag: 'wx' });
}

export function bashCommand(line, directory, marker) {
  const bashPath = process.platform === 'win32' ? directory.replaceAll('\\', '/') : directory;
  requireValue(!/[\x00-\x1f\x7f]/.test(bashPath), 'INVALID_INPUT', 'Choose a single-line capture directory.');
  const script = quote(bashPath + '/capture.bash');
  const command = 'builtin source ' + script + ' ' + quote(line) + ' ' + marker + ' "$@"';
  requireValue(Buffer.byteLength(command) <= 3072, 'INVALID_INPUT', 'Use a shorter foreground Bash command.');
  return command;
}

// Bind a one-use directory to the operator's configured SFTP destination.
// Only generated names enter the batch language. The terminal supplies
// neither a local path nor an SSH destination.
export async function remoteCapture(local, signal) {
  const host = process.env.VTB_CAPTURE_SSH_HOST;
  requireValue(host, 'CAPTURE_UNAVAILABLE', 'Set VTB_CAPTURE_SSH_HOST to the authorized OpenSSH alias for this shell.');
  const args = ['-q', '-b', '-', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', ...sshOptions(host, process.env.VTB_SSH_CONFIG), host];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^VTB_/i.test(key)));
  const directory = '/tmp/vtb-' + randomBytes(16).toString('hex');
  function transfer(steps, cancel = signal) {
    return new Promise((resolve, reject) => {
      const child = spawn('sftp', args, {
        cwd: local, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], env, signal: cancel ?? undefined, timeout: 30000,
      });
      const failed = () => reject(new BridgeError('CAPTURE_TRANSFER_FAILED', 'Check the approved SFTP alias and command log files.'));
      child.once('error', failed);
      child.once('close', code => code === 0 ? resolve() : failed());
      child.stdin.on('error', failed);
      child.stdin.end(steps.join('\n') + '\n');
    });
  }
  try {
    await transfer(['mkdir ' + directory, 'chmod 700 ' + directory, 'put capture.bash ' + directory + '/capture.bash']);
  } catch (error) {
    // A failed batch may have created the directory before it failed. The
    // generated name lets the operator inspect it without guessing ownership.
    throw new BridgeError(error.code, error.message + ' Possible temporary directory: ' + directory);
  }
  const remove = ['rm capture.bash', 'rmdir ' + directory];
  return {
    directory,
    async collect() {
      await transfer(['cd ' + directory, '-get status.json', 'get stdout', 'get stderr']);
    },
    async cleanup(complete) {
      const files = complete ? ['rm stdout', 'rm stderr', 'rm status.json'] : [];
      await transfer(['cd ' + directory, ...files, ...remove], null);
    },
  };
}
