import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { BridgeError } from './errors.js';

// node-pty@1.1.0 ships both Darwin helpers as 0644 (microsoft/node-pty#850).
// Match the locked npm archive before adding owner execute permission.
const helpers = {
  arm64: { size: 50480, sha256: '21c589109bca43e287df884f3c34ab888033a83927ea7d273949ac5030583f26' },
  x64: { size: 9248, sha256: '46a4455777c6122d7e71cd706ea4b37b19bedd297684be8b6dabb833ff2a3965' },
};

function restoreOwnerExecute(file) {
  const expected = helpers[process.arch];
  if (!expected) return;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const mode = stat.mode & 0o7777;
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
        ![0o600, 0o640, 0o644].includes(mode) || stat.size !== expected.size ||
        createHash('sha256').update(readFileSync(fd)).digest('hex') !== expected.sha256) return;
    fchmodSync(fd, mode | 0o100);
  } finally {
    closeSync(fd);
  }
}

function unavailable(error) {
  const code = ['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ELOOP'].includes(error.code) ? ` (${error.code})` : '';
  return new BridgeError('SPAWN_FAILED',
    `The macOS node-pty spawn-helper is unavailable${code}. Install an approved native build with an executable helper.`);
}

export function ensureDarwinHelper(file) {
  try {
    accessSync(file, constants.X_OK);
    return;
  } catch (error) {
    if (error.code !== 'EACCES') throw unavailable(error);
  }
  try {
    restoreOwnerExecute(file);
    accessSync(file, constants.X_OK);
  } catch (error) {
    throw unavailable(error);
  }
}
