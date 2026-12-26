// A Bash capture is one guarded input in the existing shell. tee forwards
// both streams to the shared terminal while retaining the original bytes.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BridgeError, requireValue } from './errors.js';
import { sshOptions } from './ssh.js';

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function bashCommand(line, directory, marker) {
  const name = '_vtb_' + marker;
  const bashPath = process.platform === 'win32' ? directory.replaceAll('\\', '/') : directory;
  // Publish the foreground command status independently of the two readers.
  // Atomic replacement lets the local adapter read it even before tee sees EOF.
  const publish = '(umask 077; builtin printf \'{"exitCode":%s,"pipeline":[%s],"complete":%s}\\n\' "$_vtbr" "${_vtbs// /,}" "$_vtbok" >|"$_vtbd/status.tmp" && command mv -f -- "$_vtbd/status.tmp" "$_vtbd/status.json") || :;';
  const command = [
    name + '() {',
    'local _vtbd=' + quote(bashPath) + ' _vtbo _vtbe _vtbp _vtbq _vtbr _vtbs _vtbj _vtbjob _vtbok=false;',
    '[[ $BASH_VERSINFO -ge 5 && -d "$_vtbd" && -O "$_vtbd" && -f "$_vtbd/ready" ]] && command -v tee >/dev/null && command -v mv >/dev/null || return 1;',
    'exec {_vtbo}> >(umask 077; command tee "$_vtbd/stdout") || return 1;',
    '_vtbp=$!;',
    'exec {_vtbe}> >(umask 077; command tee "$_vtbd/stderr" >&2) || { exec {_vtbo}>&-; return 1; };',
    '_vtbq=$!;',
    '_vtbj="$(builtin jobs -p)";',
    // The status and individual pipe results must be expanded together.
    'builtin eval -- ' + quote(line) + "$'\\n'" + quote('_vtbr=$? _vtbs="${PIPESTATUS[*]}"') + ' >&$_vtbo 2>&$_vtbe;',
    // A still-unwaited new job makes a foreground return code insufficient.
    // Existing jobs and explicitly waited jobs do not affect this receipt.
    'for _vtbjob in $(builtin jobs -p); do [[ $\'\\n\'"$_vtbj"$\'\\n\' == *$\'\\n\'"$_vtbjob"$\'\\n\'* ]] || { _vtbr=null; _vtbs=""; }; done;',
    publish,
    'exec {_vtbo}>&- {_vtbe}>&-;',
    '_vtbok=true;',
    'wait "$_vtbp" || _vtbok=false;',
    'wait "$_vtbq" || _vtbok=false;',
    publish,
    '};', name + ';', 'unset -f ' + name + ';',
    "printf '\\nVTB%s\\n' " + quote(marker),
  ].join(' ');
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
  await writeFile(path.join(local, 'ready'), '', { flag: 'wx', mode: 0o600 });
  try {
    await transfer(['mkdir ' + directory, 'chmod 700 ' + directory, 'put ready ' + directory + '/ready']);
  } catch (error) {
    // A failed batch may have created the directory before it failed. The
    // generated name lets the operator inspect it without guessing ownership.
    throw new BridgeError(error.code, error.message + ' Possible temporary directory: ' + directory);
  }
  const remove = ['rm ready', 'rmdir ' + directory];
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
