// Lifetime of one local listener. No shell state, screen or bearer secret is
// persisted here. Only the broker that wins the claim may publish or clean up.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { BridgeError, requireValue } from './errors.js';
import { clearGuided } from './guided.js';
import { uuid, protocol } from './protocol.js';
import {
  bridgeInfo, endpoint, operatorPath, processGone, publishPrivate, readJSON, readRegistration,
  registrationPath, runtimeDirectory, verifyPath,
} from './ipc.js';

export const identity = { runtimeId: bridgeInfo().runtimeId, brokerInstanceId: randomUUID() };
const registration = { ...identity, pid: process.pid, endpoint, protocol };
const directory = path.join(runtimeDirectory, 'broker.owner');
const staging = directory + '.' + identity.brokerInstanceId;
const key = record => record.pid + '.' + record.brokerInstanceId;
const marker = path.join(directory, key(registration));
const owned = { ...registration, credentials: {} };
const occupied = () => new BridgeError('BROKER_RUNNING', 'The runtime is already claimed. Check the running broker.');
const invalid = 'Runtime ownership could not be verified. Use an empty private runtime or inspect the old broker.';

// Publish a nonempty directory atomically, including the unique owner token.
// After a crash contenders race to rename that exact token. No contender can
// remove a successor's token, even if its liveness check was arbitrarily late.
async function claim() {
  await fs.mkdir(staging, { mode: 0o700 });
  const entry = path.join(staging, key(registration));
  try {
    await fs.writeFile(entry, JSON.stringify(owned), { flag: 'wx', mode: 0o600 });
    await fs.rename(staging, directory);
    return null;
  } catch (error) {
    await fs.rm(entry, { force: true });
    await fs.rmdir(staging);
    if (!await verifyPath(directory, 'directory', true)) throw error;
  }
  const entries = await fs.readdir(directory);
  requireValue(entries.length === 1, 'INVALID_REGISTRATION', invalid);
  const [pid, id] = entries[0].split('.');
  requireValue(/^[1-9][0-9]*$/.test(pid) && Number.isSafeInteger(Number(pid)) && uuid.safeParse(id).success &&
    entries[0] === pid + '.' + id,
    'INVALID_REGISTRATION', invalid);
  if (!processGone(Number(pid))) throw occupied();
  const file = path.join(directory, entries[0]);
  if (!await verifyPath(file, 'file', true)) throw occupied();
  const old = await readJSON(file, true);
  if (old === undefined) throw occupied();
  requireValue(uuid.safeParse(old?.brokerInstanceId).success && Number.isSafeInteger(old.pid) && old.pid > 0 &&
    old.runtimeId === identity.runtimeId && old.endpoint === endpoint && old.protocol === protocol &&
    old.credentials && typeof old.credentials === 'object' && !Array.isArray(old.credentials),
    'INVALID_REGISTRATION', invalid);
  // Reclamation first renames the marker to the new claimant's token, then
  // cleans the old owner's files. If that claimant also crashes, the marker
  // still contains the previous record. Both recorded PIDs must be absent.
  const previousOwner = old.pid === Number(pid);
  requireValue(previousOwner === (old.brokerInstanceId === id), 'INVALID_REGISTRATION', invalid);
  if (!previousOwner && !processGone(old.pid)) throw occupied();
  try { await fs.rename(file, marker); }
  catch (error) {
    if (error.code === 'ENOENT') throw occupied();
    throw error;
  }
  return old;
}

async function release() {
  const entries = await fs.readdir(directory);
  requireValue(entries.length === 1 && entries[0] === key(registration), 'INVALID_REGISTRATION', invalid);
  await fs.rename(directory, staging);
  await fs.unlink(path.join(staging, key(registration)));
  await fs.rmdir(staging);
}

function socketId() {
  const { dev, ino } = lstatSync(endpoint, { bigint: true });
  return dev + ':' + ino;
}

async function reclaimSocket(previous) {
  if (process.platform === 'win32' || !await verifyPath(endpoint, 'socket', true)) return;
  requireValue(previous?.socketId === socketId(), 'INVALID_REGISTRATION', invalid);
  const refused = await new Promise(resolve => {
    const probe = net.createConnection(endpoint);
    probe.setTimeout(1000, () => probe.destroy());
    probe.once('connect', () => probe.destroy());
    probe.once('error', error => resolve(error.code === 'ECONNREFUSED'));
    probe.once('close', () => resolve(false));
  });
  requireValue(refused, 'BROKER_RUNNING', 'Cannot reclaim a potentially live socket.');
  requireValue(previous.socketId === socketId(), 'INVALID_REGISTRATION', invalid);
  await fs.unlink(endpoint);
}

// Preserve the M02 credential file format. The private owner record tracks
// issued principal IDs separately so recovery never globs client files.
export function publishCredential(file, credential) {
  owned.credentials[path.basename(file)] = credential.principalId;
  publishPrivate(marker, owned);
  publishPrivate(file, credential);
}

export function revokedCredential(file) {
  delete owned.credentials[path.basename(file)];
  publishPrivate(marker, owned);
}

async function cleanCredentials(record) {
  for (const [name, id] of Object.entries(record.credentials)) {
    requireValue(uuid.safeParse(id).success && (name === 'operator.json' || name === 'client-' + id + '.json'),
      'INVALID_REGISTRATION', invalid);
    const file = path.join(runtimeDirectory, name);
    if (await verifyPath(file, 'file', true)) {
      requireValue((await readJSON(file)).principalId === id, 'INVALID_REGISTRATION', invalid);
      await fs.unlink(file);
    }
  }
}

function cleanLocalSettings(brokerInstanceId) {
  try { clearGuided(brokerInstanceId); }
  catch (error) { console.error('Guided settings cleanup failed:', error.code || error.name); }
}

export async function claimRuntime() {
  const old = await claim();
  try {
    const record = await readRegistration();
    requireValue(!record || processGone(record.pid) &&
      (!old || record.brokerInstanceId === old.brokerInstanceId && record.pid === old.pid),
    'INVALID_REGISTRATION', invalid);
    const previous = old ?? record;
    await reclaimSocket(previous);
    if (old) await cleanCredentials(old);
    requireValue(!await verifyPath(operatorPath, 'file', true), 'INVALID_REGISTRATION', invalid);
    if (record) await fs.unlink(registrationPath);
    if (previous) cleanLocalSettings(previous.brokerInstanceId);
    if (old) publishPrivate(marker, owned);
    return previous?.brokerInstanceId ?? null;
  } catch (error) {
    if (old) await fs.rename(marker, path.join(directory, key(old)));
    else await release();
    throw error;
  }
}

export function recordEndpoint() {
  if (process.platform === 'win32') return;
  owned.socketId = socketId();
  publishPrivate(marker, owned);
}

export function publishRegistration(recovery) {
  publishPrivate(registrationPath, recovery ? { ...registration, recovery } : registration);
}

export async function releaseRuntime() {
  const record = await readRegistration();
  requireValue(!record || record.brokerInstanceId === identity.brokerInstanceId && record.pid === process.pid,
    'INVALID_REGISTRATION', invalid);
  requireValue((await readJSON(marker)).brokerInstanceId === identity.brokerInstanceId, 'INVALID_REGISTRATION', invalid);
  await cleanCredentials(owned);
  if (record) await fs.unlink(registrationPath);
  cleanLocalSettings(identity.brokerInstanceId);
  await release();
}
