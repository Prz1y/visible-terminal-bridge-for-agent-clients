import { createHash, randomUUID } from 'node:crypto';
import { requireValue } from './errors.js';

const lifetimeMs = 5 * 60 * 1000;
const secrets = new Map();
const windows = process.platform === 'win32';
const keyFor = ref => createHash('sha256').update(ref).digest('hex');
const envKey = name => windows ? name.toUpperCase() : name;
const invalid = 'The reference is unavailable for this principal, operation or variable.';

function validName(name) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
    !/^(?:__proto__|TERM|WSLENV|VTB_RUNTIME_DIR|VTB_CREDENTIAL_FILE|VTB_BROKER_INSTANCE_ID|VTB_INHERIT_ENV|VTB_SSH_.*|VTB_AUDIT|VTB_RECORDING|VTB_CONVERSATION_ID|VTB_AUTO_TAKEOVER|VTB_RECOVERY_MS|CODEX_.*)$/i.test(name);
}

// Delete the value at expiry or consumption. Keep a short, bounded status
// record indexed by a digest so a dropped response can be investigated.
function retire(key, secret, state) {
  clearTimeout(secret.timer);
  delete secret.value;
  secret.state = state;
  secret.timer = setTimeout(() => secrets.delete(key), lifetimeMs).unref();
}

function lookup(ref) {
  const key = keyFor(ref);
  const secret = secrets.get(key);
  if (secret?.state === 'available' && performance.now() >= secret.deadline) retire(key, secret, 'expired');
  return secret;
}

export function registerSecret({ value, purpose = 'create-env', name, operationId, ttlMs = lifetimeMs }, principalId, issuer) {
  requireValue(typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 8192 &&
    !/[\0\r\n]/.test(value), 'INVALID_SECRET', 'Provide one nonempty line of at most 8192 UTF-8 bytes.');
  requireValue(purpose === 'create-env' && (name === undefined || validName(name)) &&
    (issuer === principalId || name || operationId), 'INVALID_SECRET_SCOPE',
  'Use an environment reference and bind a delegated grant to a variable or create operation.');
  requireValue(secrets.size < 4096, 'SECRET_LIMIT', 'Secret registration capacity reached.');
  const ref = randomUUID();
  const key = keyFor(ref);
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const secret = { value, expiresAt, deadline: performance.now() + ttlMs, principalId, name, operationId, state: 'available' };
  secret.timer = setTimeout(() => retire(key, secret, 'expired'), ttlMs).unref();
  secrets.set(key, secret);
  return { ref, expiresAt };
}

export function secretStatus(ref, principalId, operator) {
  const secret = lookup(ref);
  if (!secret || !operator && secret.principalId !== principalId) return { state: 'unknown', expiresAt: null };
  return { state: secret.state, expiresAt: secret.expiresAt };
}

export function revokeSecret(ref) {
  const secret = lookup(ref);
  requireValue(secret?.state === 'available', 'INVALID_SECRET_REF', invalid);
  retire(keyFor(ref), secret, 'revoked');
  return { revoked: true };
}

export function revokeRecipient(principalId) {
  for (const [key, secret] of secrets) {
    if (secret.principalId === principalId && secret.state === 'available') retire(key, secret, 'revoked');
  }
}

// Allow ordinary login, shell and tool discovery. A trusted operator can
// name additional non-secret variables at broker start. Preserve permission
// constraints and the isolated runtime, never broker credentials.
const inherited = new Set((
  'PATH PATHEXT HOME SHELL USER LOGNAME TMP TEMP TMPDIR LANG LANGUAGE TZ TERM_PROGRAM COLORTERM NO_COLOR ' +
  'USERPROFILE USERNAME USERDOMAIN HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA ALLUSERSPROFILE PUBLIC ' +
  'SYSTEMROOT SYSTEMDRIVE WINDIR COMSPEC OS PROCESSOR_ARCHITECTURE NUMBER_OF_PROCESSORS COMPUTERNAME ' +
  'PROGRAMDATA PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432 COMMONPROGRAMFILES COMMONPROGRAMFILES(X86) ' +
  'COMMONPROGRAMW6432 PSMODULEPATH PSModuleAnalysisCachePath POWERSHELL_TELEMETRY_OPTOUT ' +
  'XDG_CONFIG_HOME XDG_CACHE_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_RUNTIME_DIR ZDOTDIR ' +
  'VTB_RUNTIME_DIR CODEX_PERMISSION_PROFILE CODEX_SANDBOX_NETWORK_DISABLED'
).toUpperCase().split(' '));

export function userEnvironment(source = process.env) {
  const extra = new Set((source.VTB_INHERIT_ENV || '').split(',').map(s => s.trim())
    .filter(name => validName(name) && !/^VTB_/i.test(name)).map(envKey));
  const entries = Object.entries(source).filter(([name]) =>
    inherited.has(envKey(name)) || /^LC_(CTYPE|TIME|COLLATE|MONETARY|NUMERIC|MESSAGES|ALL|PAPER|NAME|ADDRESS|TELEPHONE|MEASUREMENT|IDENTIFICATION)$/.test(name) ||
    extra.has(envKey(name)));
  const env = Object.fromEntries(entries);
  const names = new Set(entries.map(([name]) => envKey(name)));
  const forwarded = (source.WSLENV || '').split(':').filter(item => names.has(envKey(item.split('/')[0])));
  if (forwarded.length) env.WSLENV = forwarded.join(':');
  return env;
}

// Resolve the whole request before consuming any reference. Never mutate the
// broker environment, including on failed spawns. A spawn attempt is one use.
export function childEnvironment({ envRefs = {}, wsl = false, operationId }, principalId) {
  requireValue(envRefs && typeof envRefs === 'object' && !Array.isArray(envRefs),
    'INVALID_ENV', 'Specify a map from environment names to secret references.');
  const entries = Object.entries(envRefs);
  requireValue(typeof wsl === 'boolean' && (!wsl || windows && entries.length > 0),
    'INVALID_ENV', 'WSL forwarding requires environment references on Windows.');
  const env = { ...userEnvironment(), TERM: 'xterm-256color' };
  const names = new Set();
  const resolved = new Map();
  for (const [name, ref] of entries) {
    const key = envKey(name);
    requireValue(validName(name) && !names.has(key),
    'INVALID_ENV', 'Invalid, duplicate or reserved environment name.');
    names.add(key);
    const secret = lookup(ref);
    requireValue(secret?.state === 'available' && secret.principalId === principalId && !resolved.has(ref) &&
      (!secret.name || secret.name === name) &&
      (!secret.operationId || secret.operationId.toLowerCase() === operationId?.toLowerCase()),
    'INVALID_SECRET_REF', invalid);
    resolved.set(ref, secret);
    if (windows) {
      for (const old of Object.keys(env)) if (old.toUpperCase() === key) delete env[old];
    }
    env[name] = secret.value;
  }
  if (wsl) {
    const inherited = (env.WSLENV || '').split(':')
      .filter(item => item && !names.has(item.split('/')[0].toUpperCase()));
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'WSLENV') delete env[key];
    env.WSLENV = [...inherited, ...entries.map(([name]) => `${name}/u`)].join(':');
  }
  for (const [ref, secret] of resolved) retire(keyFor(ref), secret, 'consumed');
  return env;
}
