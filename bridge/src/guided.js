import { readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { requireValue } from './errors.js';
import {
  checkPermissionProfile, processGone, publishPrivate, readJSON, readRegistration,
  requireLocalOperator, runtimeDirectory, verifyPath,
} from './ipc.js';
import { uuid } from './protocol.js';

function canonical(value) {
  return uuid.safeParse(value).success && value === value.toLowerCase();
}

function recordPath(brokerInstanceId, session) {
  requireValue(canonical(brokerInstanceId) && canonical(session), 'INVALID_PARAMS', 'Expected exact canonical broker and session UUIDs.');
  return path.join(runtimeDirectory, `guided-${brokerInstanceId}-${session}.json`);
}

async function verifyRuntime(brokerInstanceId) {
  checkPermissionProfile();
  requireValue(process.env.VTB_SSH_HOST === undefined, 'FORBIDDEN', 'Guided prompts are local only.');
  await verifyPath(runtimeDirectory, 'directory');
  const registration = await readRegistration();
  requireValue(registration?.brokerInstanceId === brokerInstanceId && !processGone(registration.pid),
    'STALE_INSTANCE', 'Guided prompt settings belong to the active local broker.');
}

// The caller has an authenticated local connection and a resolved session.
// Settings bless no input, lease, or prompt by themselves. Unavailable or
// unreadable records always mean disabled.
export async function guidedEnabled(brokerInstanceId, session) {
  try {
    const file = recordPath(brokerInstanceId, session);
    await verifyRuntime(brokerInstanceId);
    if (!await verifyPath(file, 'file', true)) return false;
    const record = await readJSON(file);
    return Object.keys(record).length === 3 && record.brokerInstanceId === brokerInstanceId &&
      record.session === session && record.enabled === true;
  } catch {
    return false;
  }
}

// Only the local operator UI writes these settings. One atomic file per
// session also allows independent changes by concurrent TUI instances.
export async function setGuided(brokerInstanceId, session, enabled) {
  requireLocalOperator();
  requireValue(typeof enabled === 'boolean', 'INVALID_PARAMS', 'Expected a guided prompt setting.');
  const file = recordPath(brokerInstanceId, session);
  await verifyRuntime(brokerInstanceId);
  if (enabled) {
    await verifyPath(file, 'file', true);
    publishPrivate(file, { brokerInstanceId, session, enabled: true });
  } else removeGuided(brokerInstanceId, session);
  try {
    await verifyRuntime(brokerInstanceId);
  } catch (error) {
    // Registration can vanish while the operator UI publishes its choice.
    removeGuided(brokerInstanceId, session);
    throw error;
  }
}

function unlinkRecord(file) {
  try { unlinkSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// Broker lifecycle code only removes its own local setting records. This
// introduces no protocol operation and requires no session screen access.
export function removeGuided(brokerInstanceId, session) {
  unlinkRecord(recordPath(brokerInstanceId, session));
}

export function clearGuided(brokerInstanceId) {
  requireValue(canonical(brokerInstanceId), 'INVALID_PARAMS', 'Expected the exact broker UUID.');
  const prefix = `guided-${brokerInstanceId}-`;
  for (const name of readdirSync(runtimeDirectory)) {
    if (!name.startsWith(prefix)) continue;
    const match = /^([a-f0-9-]{36})\.json(?:\.[a-f0-9]{16}\.tmp)?$/.exec(name.slice(prefix.length));
    if (match && canonical(match[1])) unlinkRecord(path.join(runtimeDirectory, name));
  }
}
