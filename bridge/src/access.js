import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { BridgeError, requireValue } from './errors.js';
import { operatorPath, runtimeDirectory } from './ipc.js';
import { publishCredential, revokedCredential } from './ownership.js';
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

// Every dispatch, including raw protocol requests, goes through this check.
// Explicit null is discovery. Unclassified new methods fail closed.
export function authorize(context, method, params, findView) {
  const permission = required[method];
  if (permission !== null && !allowed(context, permission)) deny();
  if (method === 'secret-status' && !allowed(context, 'read') && !allowed(context, 'secret-use') && !allowed(context, 'secret')) deny();
  if (params.session && !visibleSession(context, params.session)) deny();
  if (method === 'logs' && !allowed(context, params.recording ? 'recording' : 'audit')) deny();
  if (method === 'snapshot' && params.history && !allowed(context, 'history')) deny();
  if (method === 'create' && params.captureOutput && !allowed(context, 'history')) deny();
  if (method === 'create' && Object.keys(params.envRefs || {}).length && !allowed(context, 'secret-use')) deny();
  if (method === 'attach' && params.viewId && context.access.principalId !== operatorId) deny();
  const id = params.viewId ?? params.tabOf;
  if (id) {
    const view = findView(id);
    if (!visibleView(context, view)) deny();
    if (method === 'close-view' && view.ownerId !== context.access.principalId && !allowed(context, 'close-others')) deny();
  }
}

export function agentLabel(context, requested) {
  return context.access.principalId === operatorId ? requested : context.access.displayName;
}

function credentialPath(id) {
  return id === operatorId ? operatorPath : path.join(runtimeDirectory, 'client-' + id + '.json');
}

function publish(access) {
  const token = randomBytes(32).toString('hex');
  const { principalId } = access;
  publishCredential(credentialPath(principalId), { principalId, token });
  principals.set(principalId, { access, token, connections: new Set() });
  return access;
}

export function bootstrap() {
  publish({ principalId: operatorId, displayName: 'Local operator', role: 'control',
    permissions: rolePermissions.control, sessions: '*', views: '*' });
}

export function grant(params) {
  const { permissions, role } = params;
  requireValue(permissions.every(p => rolePermissions[role].includes(p)), 'FORBIDDEN', 'Invalid role permissions.');
  const has = p => permissions.includes(p);
  requireValue((!has('audit') || has('read')) && (!has('recording') || has('audit') && has('history')),
    'INVALID_PARAMS', 'Audit requires read. Recording also requires audit and history.');
  requireValue((!has('history') && !has('attach') && !has('input') && !has('open') || has('read')) &&
    (!has('resize') && !has('human-input') || has('attach')) && (!has('secret-use') || has('create')) &&
    (!has('private-input') || has('human-input')) &&
    (!has('close-others') || has('close-view')), 'INVALID_PARAMS', 'Missing prerequisite permission.');
  return publish({ principalId: randomUUID(), ...params });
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
  connections.add(context);
  context.peer.once('closed', () => connections.delete(context));
  return context.access;
}

export function secretRecipient(context, id = context.access.principalId) {
  if (!principals.get(id)?.access.permissions.includes('secret-use')) deny();
  return id;
}

export function invalidate(principalId, rotate = false) {
  const record = principals.get(principalId);
  requireValue(record && principalId !== operatorId, 'PRINCIPAL_NOT_FOUND', 'No such delegated principal.');
  if (rotate) publish(record.access);
  else principals.delete(principalId);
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
