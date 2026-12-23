import { randomUUID } from 'node:crypto';
import { requireValue } from './errors.js';

const lifetimeMs = 5 * 60 * 1000;
const secrets = new Map();

export function registerSecret(value, principalId) {
  requireValue(typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 8192 &&
    !/[\0\r\n]/.test(value), 'INVALID_SECRET', 'Provide one nonempty line of at most 8192 UTF-8 bytes.');
  const ref = randomUUID();
  const expiresAt = Date.now() + lifetimeMs;
  const timer = setTimeout(() => secrets.delete(ref), lifetimeMs).unref();
  secrets.set(ref, { value, expiresAt, timer, principalId });
  return { ref, expiresAt: new Date(expiresAt).toISOString() };
}

// Resolve the whole request before consuming any reference. Never mutate the
// broker environment, including on failed spawns. A spawn attempt is one use.
export function childEnvironment({ envRefs = {}, wsl = false }, principalId) {
  requireValue(envRefs && typeof envRefs === 'object' && !Array.isArray(envRefs),
    'INVALID_ENV', 'Specify a map from environment names to secret references.');
  const entries = Object.entries(envRefs);
  const windows = process.platform === 'win32';
  requireValue(typeof wsl === 'boolean' && (!wsl || windows && entries.length > 0),
    'INVALID_ENV', 'WSL forwarding requires environment references on Windows.');
  const env = { ...process.env, TERM: 'xterm-256color' };
  const names = new Set();
  for (const [name, ref] of entries) {
    const key = windows ? name.toUpperCase() : name;
    requireValue(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !names.has(key) &&
      !/^(?:__proto__|TERM|WSLENV|VTB_RUNTIME_DIR|VTB_CREDENTIAL_FILE|VTB_BROKER_INSTANCE_ID|CODEX_PERMISSION_PROFILE)$/i.test(name),
    'INVALID_ENV', 'Invalid, duplicate or reserved environment name.');
    names.add(key);
    const secret = secrets.get(ref);
    requireValue(secret && secret.principalId === principalId && secret.expiresAt > Date.now(), 'INVALID_SECRET_REF',
      'An environment reference is unknown, expired or already used.');
    if (windows) {
      for (const old of Object.keys(env)) if (old.toUpperCase() === key) delete env[old];
    }
    env[name] = secret.value;
  }
  if (wsl) {
    const inherited = (process.env.WSLENV || '').split(':')
      .filter(item => item && !names.has(item.split('/')[0].toUpperCase()));
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'WSLENV') delete env[key];
    env.WSLENV = [...inherited, ...entries.map(([name]) => `${name}/u`)].join(':');
  }
  for (const ref of new Set(Object.values(envRefs))) {
    clearTimeout(secrets.get(ref).timer);
    secrets.delete(ref);
  }
  return env;
}
