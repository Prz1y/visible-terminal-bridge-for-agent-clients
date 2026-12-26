import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { bindingFile, isBindingFile, validateBinding } from './bindings.js';
import { BridgeError, requireValue } from './errors.js';
import { operatorPath, publishPrivate, readJSON, runtimeDirectory, verifyPath } from './ipc.js';
import { identity, publishCredential, revokedCredential } from './ownership.js';
import { rolePermissions } from './protocol.js';

const principals = new Map();
const operatorId = randomUUID();
function deny() {
  throw new BridgeError('FORBIDDEN', 'This operation or target is outside the grant.');
}

export function allowed(context, permission) {
  return context.access.permissions.includes(permission);
}

export function visibleSession(context, id) {
  const { sessions } = context.access;
  return sessions === '*' || sessions.includes(id);
}

export function visibleView(context, view) {
  const { views, principalId } = context.access;
  return visibleSession(context, view.session.id) &&
    (views === '*' || views.includes(view.viewId) || view.ownerId === principalId);
}

const required = {
  subscribe: 'read', unsubscribe: 'read',
  logs: null,
  ping: null, info: null, list: null,
  grant: 'manage', rotate: 'manage', revoke: 'manage', secret: 'secret', stop: 'stop',
  'secret-status': null, 'revoke-secret': 'secret', 'human-private': 'private-input',
  create: 'create', snapshot: 'read', output: 'history', wait: 'read', acquire: 'lease', renew: 'lease', release: 'lease',
  'operation-status': 'read',
  input: 'input', open: 'open', focus: 'focus', 'close-view': 'close-view',
  attach: 'attach', 'view-ready': 'attach', detach: 'attach', resize: 'resize',
  'human-input': 'human-input', 'human-grant': 'human-input', 'human-takeover': 'human-input',
  close: 'close', forget: 'forget',
};

const conversationMethods = new Set([
  'create', 'acquire', 'renew', 'input', 'release', 'operation-status', 'close', 'snapshot', 'wait',
]);

// Every dispatch, including raw protocol requests, goes through this check.
// Explicit null is discovery. Unclassified new methods fail closed.
export function authorize(context, method, params, findView) {
  const permission = required[method];
  if (permission !== null && !allowed(context, permission)) deny();
  if (method === 'secret-status' && !allowed(context, 'read') && !allowed(context, 'secret-use') && !allowed(context, 'secret')) deny();
  if (params.session && !visibleSession(context, params.session)) deny();
  // Enforce the shared-client policy at the broker, including raw and relayed
  // requests. Observer reads cannot acknowledge a handoff.
  if (context.access.requireConversation && context.access.role === 'agent' && conversationMethods.has(method)) {
    requireValue(params.conversationId, 'CONVERSATION_REQUIRED',
      'This grant requires a stable conversationId UUID for each chat. Never share it across chats.');
  }
  if (method === 'logs' && !allowed(context, params.recording ? 'recording' : 'audit')) deny();
  if (method === 'snapshot' && params.history && !allowed(context, 'history')) deny();
  if (method === 'acquire' && params.includeSnapshot) {
    if (!allowed(context, 'read')) deny();
    if (params.history && !allowed(context, 'history')) deny();
  }
  if (method === 'create' && params.captureOutput && !allowed(context, 'history')) deny();
  if (method === 'create' && Object.keys(params.envRefs || {}).length && !allowed(context, 'secret-use')) deny();
  if (method === 'create' && params.attach && !allowed(context, 'open')) deny();
  if (method === 'attach' && params.viewId && context.access.principalId !== operatorId) deny();
  const id = params.viewId ?? params.tabOf?.toLowerCase();
  if (id) {
    const view = findView(id);
    if (!visibleView(context, view)) deny();
    if (method === 'close-view') {
      if (view.ownerId !== context.access.principalId && !allowed(context, 'close-others')) deny();
      const { control } = view.session;
      requireValue(context.access.role === 'control' || control.owner !== 'human' || control.viewId !== id || control.disconnected,
        'HUMAN_CONTROL', 'The human is using this view. Wait for handoff or detach.');
    }
  }
}

export function agentLabel(context, requested) {
  return context.access.principalId === operatorId ? requested : context.access.displayName;
}

function credentialPath(id) {
  return id === operatorId ? operatorPath : path.join(runtimeDirectory, 'client-' + id + '.json');
}

function publish(access, bindingId) {
  const token = randomBytes(32).toString('hex');
  const { principalId } = access;
  publishCredential(credentialPath(principalId), { principalId, token, bindingId });
  principals.set(principalId, { access, token, bindingId, epoch: Symbol(), connections: new Set() });
  return access;
}

export async function bootstrap() {
  publish({ principalId: operatorId, displayName: 'Local operator', role: 'control',
    permissions: rolePermissions.control, sessions: '*', views: '*' });
  // Only the runtime owner reaches this point. Publish the registration
  // after all policies have been checked and their new credentials issued.
  for (const name of await readdir(runtimeDirectory)) {
    if (!isBindingFile(name)) continue;
    const file = path.join(runtimeDirectory, name);
    await verifyPath(file, 'file');
    const { policy, bindingId } = validateBinding(runtimeDirectory, file, await readJSON(file), identity.runtimeId);
    grant({ ...policy, managed: true }, bindingId);
  }
}

export function grant({ managed, ...params }, bindingId = managed ? randomUUID() : undefined) {
  const { permissions, role } = params;
  requireValue(permissions.every(p => rolePermissions[role].includes(p)), 'FORBIDDEN', 'Invalid role permissions.');
  const has = p => permissions.includes(p);
  requireValue(!params.requireConversation || role === 'agent' && (has('lease') || has('create')),
    'INVALID_PARAMS', 'Conversation enforcement requires an agent grant with lease or create permission.');
  requireValue((!has('audit') || has('read')) && (!has('recording') || has('audit') && has('history')),
    'INVALID_PARAMS', 'Audit requires read. Recording also requires audit and history.');
  requireValue((!has('history') && !has('attach') && !has('input') && !has('open') || has('read')) &&
    (!has('resize') && !has('human-input') || has('attach')) && (!has('secret-use') || has('create')) &&
    (!has('private-input') || has('human-input')) &&
    (!has('close-others') || has('close-view')), 'INVALID_PARAMS', 'Missing prerequisite permission.');
  const access = publish({ principalId: randomUUID(), ...params }, bindingId);
  if (!bindingId) return access;
  const file = bindingFile(runtimeDirectory, bindingId);
  try {
    publishPrivate(file, { version: 1, bindingId, ...identity, principalId: access.principalId, policy: params });
  } catch (error) {
    // An unreported delegation must never remain usable. Leave a previous
    // valid policy intact if startup failed while refreshing its pointer.
    principals.delete(access.principalId);
    rmSync(credentialPath(access.principalId), { force: true });
    revokedCredential(credentialPath(access.principalId));
    throw error;
  }
  return { ...access, bindingFile: file };
}

export function authenticate(context, { principalId, token, role, lifecycleEvents }) {
  const record = principals.get(principalId);
  requireValue(record && /^[a-f0-9]{64}$/.test(token) &&
    timingSafeEqual(Buffer.from(record.token, 'hex'), Buffer.from(token, 'hex')),
  'AUTHENTICATION_FAILED', 'Invalid client credential.');
  const { access, connections } = record;
  role ??= access.role;
  if (role !== access.role && principalId !== operatorId && role !== 'observer') deny();
  const permissions = access.permissions.filter(p => rolePermissions[role].includes(p));
  if (lifecycleEvents && !permissions.includes('read')) deny();
  context.access = { ...access, role, permissions };
  context.grantEpoch = record.epoch;
  connections.add(context);
  context.peer.once('closed', () => connections.delete(context));
  return context.access;
}

// A disconnected client may already have submitted a create. Its grant
// can still receive the session unless the credential itself was invalidated.
export function currentGrant(context) {
  const record = principals.get(context.access.principalId);
  return Boolean(record && record.epoch === context.grantEpoch);
}

export function secretRecipient(context, id = context.access.principalId) {
  if (!principals.get(id)?.access.permissions.includes('secret-use')) deny();
  return id;
}

export function invalidate(principalId, rotate = false) {
  const record = principals.get(principalId);
  requireValue(record && principalId !== operatorId, 'PRINCIPAL_NOT_FOUND', 'No such delegated principal.');
  // Rotation changes the bearer only. Revoke the durable decision before
  // invalidating live state so a crash cannot restore a revoked binding.
  if (rotate) publish(record.access, record.bindingId);
  else {
    if (record.bindingId) rmSync(bindingFile(runtimeDirectory, record.bindingId), { force: true });
    principals.delete(principalId);
  }
  for (const context of record.connections) {
    context.abort.abort();
    context.peer.socket.destroy();
  }
  if (!rotate) {
    rmSync(credentialPath(principalId), { force: true });
    revokedCredential(credentialPath(principalId));
  }
  return rotate ? record.access : { principalId, revoked: true };
}

export function forgetScope(sessionId) {
  for (const { access } of principals.values()) {
    if (access.sessions === '*') continue;
    const index = access.sessions.indexOf(sessionId);
    if (index >= 0) access.sessions.splice(index, 1);
  }
}
