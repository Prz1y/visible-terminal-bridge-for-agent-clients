import assert from 'node:assert/strict';
import { deriveSessionContext, sanitizeRemoteTask, sanitizeTarget } from '../src/context.js';

// Command classification across platforms, paths and .exe suffixes.
for (const [program, expected] of [
  ['ssh', 'ssh'],
  ['ssh.exe', 'ssh'],
  ['C:\\Windows\\System32\\OpenSSH\\ssh.exe', 'ssh'],
  ['/usr/bin/ssh', 'ssh'],
  ['scp', 'scp'],
  ['SCP.EXE', 'scp'],
  ['sftp', 'sftp'],
  ['C:\\Program Files\\Git\\usr\\bin\\sftp.exe', 'sftp'],
  ['bash', 'shell'],
  ['/bin/sh', 'shell'],
  ['/usr/bin/zsh', 'shell'],
  ['fish', 'shell'],
  ['dash', 'shell'],
  ['ksh', 'shell'],
  ['cmd', 'shell'],
  ['cmd.exe', 'shell'],
  ['powershell', 'shell'],
  ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'shell'],
  ['pwsh.exe', 'shell'],
  ['node', 'other'],
  ['python3', 'other'],
  ['retained-pty', 'other'],
  ['', 'other'],
  [null, 'other'],
]) {
  assert.equal(deriveSessionContext({ program }).commandKind, expected, String(program));
}

// SSH static safe target extraction.
assert.deepEqual(
  deriveSessionContext({
    program: 'ssh.exe',
    args: ['-o', 'StrictHostKeyChecking=accept-new', 'root@10.8.149.176'],
    remoteTask: 'check 20T R67',
  }),
  {
    commandKind: 'ssh',
    target: 'root@10.8.149.176',
    targetSource: 'parsed',
    remoteTask: 'check 20T R67',
    taskSource: 'declared',
  },
);

assert.deepEqual(
  deriveSessionContext({
    program: 'ssh',
    args: ['-J', 'jump', '-p', '2222', '-i', 'C:\\keys\\id', '-l', 'ops', '10.8.149.17', 'uname', '-a'],
  }),
  {
    commandKind: 'ssh',
    target: 'ops@10.8.149.17',
    targetSource: 'parsed',
    remoteTask: null,
    taskSource: 'unknown',
  },
);

// Destination user@ wins over -l; combined short flags and all OpenSSH value-taking options.
assert.equal(
  deriveSessionContext({ program: 'ssh', args: ['-l', 'ops', 'root@10.8.149.17'] }).target,
  'root@10.8.149.17',
);
assert.equal(
  deriveSessionContext({ program: 'ssh', args: ['-vT', '-lops', '10.8.149.17'] }).target,
  'ops@10.8.149.17',
);
assert.equal(
  deriveSessionContext({ program: 'ssh', args: ['-vl', 'ops', '-p2222', '10.8.149.17'] }).target,
  'ops@10.8.149.17',
);
assert.equal(
  deriveSessionContext({
    program: 'ssh',
    args: [
      '-B', 'eth0', '-b', '127.0.0.1', '-c', 'aes256-gcm', '-D', '1080', '-E', 'ssh.log',
      '-e', 'none', '-F', 'C:\\ssh_config', '-I', 'pkcs11', '-i', 'C:\\keys\\priv',
      '-J', 'bastion', '-L', '8080:127.0.0.1:80', '-m', 'hmac-sha2-256', '-O', 'check',
      '-o', 'BatchMode=yes', '-p', '2222', '-Q', 'cipher', '-R', '9000:127.0.0.1:90',
      '-S', 'none', '-W', 'host:22', '-w', '0:0', '--', 'deploy@prod-web_01.internal', 'cat', '/etc/secret',
    ],
  }).target,
  'deploy@prod-web_01.internal',
);
assert.equal(
  deriveSessionContext({ program: 'ssh', args: ['ssh://alice:SuperSecret@10.8.149.176:2222'] }).target,
  'alice@10.8.149.176',
);
assert.equal(
  deriveSessionContext({ program: 'ssh', args: ['-l', 'ops', 'ssh://10.8.149.17:2222'] }).target,
  'ops@10.8.149.17',
);
assert.deepEqual(
  deriveSessionContext({ program: 'ssh', args: ['-V'] }),
  { commandKind: 'ssh', target: null, targetSource: 'unknown', remoteTask: null, taskSource: 'unknown' },
);
assert.equal(deriveSessionContext({ program: 'ssh', args: ['--', '-v'] }).target, null);
assert.equal(deriveSessionContext({ program: 'ssh', args: ['-l', 'bad user', '10.8.149.17'] }).target, null);
assert.equal(deriveSessionContext({ program: 'ssh', args: ['user:password@10.8.149.17'] }).target, null);

// SCP: -l is bandwidth limit (NEVER username!), Windows drive letters (C:\, D:/) are local paths!
assert.deepEqual(
  deriveSessionContext({
    program: 'scp.exe',
    args: ['-l', '8000', '-P', '2222', 'C:\\local\\pkg.tar.gz', 'root@10.8.149.176:/tmp/'],
  }),
  {
    commandKind: 'scp',
    target: 'root@10.8.149.176',
    targetSource: 'parsed',
    remoteTask: null,
    taskSource: 'unknown',
  },
);
assert.equal(
  deriveSessionContext({
    program: 'scp',
    args: ['-l', '8000', 'D:/pkg.tar.gz', '10.8.149.176:/tmp/'],
  }).target,
  '10.8.149.176',
);
assert.equal(
  deriveSessionContext({
    program: 'scp',
    args: ['host:/remote/a', 'C:\\dest\\b'],
  }).target,
  'host',
);
assert.equal(
  deriveSessionContext({
    program: 'scp',
    args: ['-i', 'C:\\keys\\id', '-J', 'jump', '-F', 'C:\\cfg', '-o', 'Port=2222', '-c', 'aes', '-S', 'ssh',
      './dir:colon/local.bin', 'ops@node-2:/srv/'],
  }).target,
  'ops@node-2',
);
assert.equal(
  deriveSessionContext({
    program: 'scp',
    args: ['scp://alice:topsecret@files.example.com:2222/upload/a.bin?token=123', 'C:\\out.bin'],
  }).target,
  'alice@files.example.com',
);
assert.deepEqual(
  deriveSessionContext({ program: 'scp', args: ['C:\\local\\a', 'D:/local/b'] }),
  { commandKind: 'scp', target: null, targetSource: 'unknown', remoteTask: null, taskSource: 'unknown' },
);

// SFTP: -l is bandwidth limit (NEVER username!), supports host, host:path, and sftp:// URI.
assert.deepEqual(
  deriveSessionContext({
    program: 'sftp',
    args: ['-l', '4000', '-P', '2222', '-b', 'C:\\batch.txt', '-B', '32768', '-R', '64', '-s', 'sftp', 'ops@10.8.149.17'],
  }),
  {
    commandKind: 'sftp',
    target: 'ops@10.8.149.17',
    targetSource: 'parsed',
    remoteTask: null,
    taskSource: 'unknown',
  },
);
assert.equal(
  deriveSessionContext({ program: 'sftp', args: ['-l', '4000', '10.8.149.17:/srv/data'] }).target,
  '10.8.149.17',
);
assert.equal(
  deriveSessionContext({ program: 'sftp', args: ['sftp://bob:secretpass@10.8.149.17:2222/var/log'] }).target,
  'bob@10.8.149.17',
);
assert.equal(deriveSessionContext({ program: 'sftp', args: ['C:\\local\\file'] }).target, null);

// Non-SSH/SCP/SFTP programs never guess target or remoteTask from args (zero secret leakage).
const shellCtx = deriveSessionContext({
  program: 'powershell.exe',
  args: ['-NoProfile', '-Command', 'ssh root@10.8.149.176; $pass="SuperSecret123"'],
});
assert.deepEqual(shellCtx, {
  commandKind: 'shell',
  target: null,
  targetSource: 'unknown',
  remoteTask: null,
  taskSource: 'unknown',
});
const otherCtx = deriveSessionContext({
  program: 'curl',
  args: ['-u', 'admin:SuperSecretToken', 'https://api.example.com/v1?key=abc'],
});
assert.deepEqual(otherCtx, {
  commandKind: 'other',
  target: null,
  targetSource: 'unknown',
  remoteTask: null,
  taskSource: 'unknown',
});
assert.ok(!JSON.stringify([shellCtx, otherCtx]).includes('SuperSecret'));

// Precedence: valid declared target > parsed target > unknown.
assert.deepEqual(
  deriveSessionContext({
    program: 'ssh.exe',
    args: ['root@10.8.149.176'],
    target: 'prod-alias',
  }),
  {
    commandKind: 'ssh',
    target: 'prod-alias',
    targetSource: 'declared',
    remoteTask: null,
    taskSource: 'unknown',
  },
);
assert.deepEqual(
  deriveSessionContext({
    program: 'powershell.exe',
    args: [],
    target: 'ops@10.8.149.17',
    remoteTask: 'inspect storage',
  }),
  {
    commandKind: 'shell',
    target: 'ops@10.8.149.17',
    targetSource: 'declared',
    remoteTask: 'inspect storage',
    taskSource: 'declared',
  },
);
// Invalid declared target falls back cleanly without leaking.
assert.deepEqual(
  deriveSessionContext({
    program: 'ssh.exe',
    args: ['root@10.8.149.176'],
    target: 'secret:pass@host/path',
  }),
  {
    commandKind: 'ssh',
    target: 'root@10.8.149.176',
    targetSource: 'parsed',
    remoteTask: null,
    taskSource: 'unknown',
  },
);

// Direct sanitizeTarget boundary checks.
assert.equal(sanitizeTarget('a'.repeat(255)), 'a'.repeat(255));
assert.equal(sanitizeTarget('a'.repeat(256)), null);
for (const bad of [
  '', ' ', 'host name', 'host\n', 'host\x00', '-flag', 'user@-host', '-user@host',
  '@host', 'user@', 'a@b@c', 'user:pass@host', 'host:22', 'host/path', 'host\\path',
  'C:\\foo', 'D:/bar', 'key=val', '主机', null, undefined, 123,
]) {
  assert.equal(sanitizeTarget(bad), null, String(bad));
}

// Direct sanitizeRemoteTask sanitization checks.
assert.equal(sanitizeRemoteTask('  check\r\n20T\tR67\x07  '), 'check 20T R67');
assert.equal(sanitizeRemoteTask('\x1b[31m排查\x1b[0m\n  存储节点  '), '排查 存储节点');
assert.equal(sanitizeRemoteTask('   \r\n\t\x00\x1f\x7f  '), null);
assert.equal(sanitizeRemoteTask(''), null);
assert.equal(sanitizeRemoteTask(null), null);
assert.equal(sanitizeRemoteTask('x'.repeat(200)), 'x'.repeat(128));
// Surrogate pair boundary: 127 ASCII chars + 1 emoji (2 UTF-16 code units = 129) must not leave a lone high surrogate.
const emojiTask = sanitizeRemoteTask('a'.repeat(127) + '🚀');
assert.equal(emojiTask, 'a'.repeat(127));
assert.ok(emojiTask.length <= 128);

console.log('PASS session context classification, OpenSSH option/operand parsing, Windows drive guard and sanitization');
