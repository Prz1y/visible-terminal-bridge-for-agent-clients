import * as z from 'zod/v4';
import { requireValue } from './errors.js';

export const protocol = 3;
export const maxFrameBytes = 8 * 1024 * 1024; // Includes the LF on JSON-lines.
export const maxPending = 64;
// Budget the complete open handshake, including host startup and identity.
// The local request has time to report a handshake failure; the relay client
// has time to receive that local receipt.
export const viewAttachTimeoutMs = 20000;
export function viewRequestTimeoutMs(method, params, relayed = false) {
  const budget = method === 'open' ? viewAttachTimeoutMs + 4000 :
    method === 'create' && params?.attach ? viewAttachTimeoutMs + 16000 : undefined;
  return budget === undefined ? undefined : budget + (relayed ? 4000 : 0);
}
export const requestId = z.int().positive();
const string = z.string();
const label = string.min(1);
const flag = z.boolean();
const count = z.int().nonnegative();
export const uuid = z.uuid();
const object = z.strictObject;
const empty = object({});
const strings = z.array(string);
const runtimeId = string.regex(/^[a-f0-9]{24}$/);
const instance = { runtimeId, brokerInstanceId: uuid };
const timestamp = z.iso.datetime();
const auditStatus = object({
  metadata: flag, recording: flag, pending: count, dropped: count, evicted: count,
  error: z.literal('AUDIT_WRITE_FAILED').nullable(),
});
const health = object({
  audit: auditStatus,
  status: z.literal('ready'), pid: z.int().positive(), startedAt: timestamp,
  launch: z.enum(['auto', 'foreground']), lostBrokerInstanceId: uuid.nullable(),
  limits: object({ activeSessions: count, retainedSessions: count, activeViews: count, retainedViews: count }),
});
const methods = z.array(label);
const delegatedRole = z.enum(['observer', 'agent', 'human']);
const role = z.enum([...delegatedRole.options, 'control']);
const ids = z.union([z.literal('*'), z.array(uuid)]);
const scope = { sessions: ids, views: ids };
export const rolePermissions = {
  observer: ['read', 'history', 'attach', 'audit', 'recording'],
  human: ['read', 'history', 'attach', 'human-input', 'private-input', 'resize'],
  agent: ['read', 'history', 'audit', 'recording', 'create', 'secret-use', 'lease', 'input', 'open', 'focus',
    'close-view', 'close-others', 'close', 'forget'],
};
rolePermissions.control = [...new Set([...Object.values(rolePermissions).flat(), 'manage', 'secret', 'stop'])];
const permissions = z.array(z.enum(rolePermissions.control));
const displayName = label.max(128).regex(/\S/);
const requireConversation = z.literal(true).optional();
const access = object({ principalId: uuid, displayName, role, permissions, ...scope, requireConversation });
const principal = object({ principalId: uuid });
const version = z.int().positive();
const timeoutMs = z.int().min(1).max(300000).optional();
const size = object({ cols: z.int().min(2).max(1000), rows: z.int().min(1).max(500) });
const target = object({ session: uuid });
const historyLines = count.max(1000);
// Optional public labels supplied at creation. They never describe the
// identity or current work of a shell, an SSH connection, or a remote host.
const creationLabel = label.max(128).regex(/\S/u).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
const creationContext = object({ target: creationLabel.optional(), remoteTask: creationLabel.optional() });
// Per call because a single MCP adapter may serve several conversations.
const conversationId = uuid.optional();
const viewTarget = object({ viewId: uuid });
const autoTakeover = z.literal(false).optional();
const holdOnExit = z.enum(['never', 'onError', 'always']);
const status = z.enum(['active', 'exited', 'lost', 'all']);

export const envelope = object({
  id: requestId, method: label.max(64), params: z.unknown(), brokerInstanceId: uuid.optional(),
});
export const failure = object({ id: requestId, error: object({ code: label, message: label }) });

const info = object({
  name: label, version: label, protocol: z.literal(protocol), platform: label,
  nodePath: label, cliPath: label, ...instance, runtimeDirectory: label, brokerRunning: flag,
  access, health,
  capabilities: object({
    methods, manualAttach: flag, viewerHost: string.nullable(), views: strings, closeView: flag,
    focus: flag, close: flag, listStatus: z.array(status), forget: flag, envRefs: flag,
    wsl: flag, observe: strings, ptyBackend: z.enum(['conpty', 'unix']).nullable(),
  }),
});
const control = object({
  owner: z.enum(['available', 'agent', 'human']), agent: string.nullable(), principalId: uuid.nullable(), generation: count,
  expiresAt: timestamp.nullable(), viewId: uuid.nullable(), disconnected: flag, private: flag,
});
const sessionInfo = object({
  id: uuid, name: label, pid: z.int().positive(), program: label, status: z.enum(['running', 'closing', 'exited', 'lost']),
  createdAt: timestamp, exitedAt: timestamp.nullable(), lostAt: timestamp.nullable(),
  sshConnection: z.literal('unknown'), remoteTask: z.literal('unknown'), private: flag,
  exit: object({ exitCode: z.int(), signal: z.int().optional() }).nullable(), size, control,
});
const view = object({
  viewId: uuid, sessionId: uuid, ownerId: uuid, kind: z.enum(['manual', 'window', 'tab']),
  state: z.enum(['opening', 'attached', 'failed', 'disconnected']), primary: flag, readOnly: flag,
  viewerPid: count.nullable(), windowId: label.optional(), windowHandle: count.optional(),
  windowPid: count.optional(), reason: label.optional(),
});
const openViewResult = view.extend({ autoTakeover });
const attachOptions = object({
  tabOf: uuid.optional(), readOnly: flag.optional(), requestId: label.max(128).optional(), autoTakeover,
});
const attachError = object({ code: label, message: label });
const createParams = object({
  name: label.optional(), program: label.optional(), args: strings.optional(), cwd: label.optional(),
  ...size.partial().shape, envRefs: z.record(string, uuid).optional(), wsl: flag.optional(), operationId: uuid.optional(),
  captureOutput: flag.optional(), conversationId, holdOnExit: holdOnExit.optional(), creationContext: creationContext.optional(),
});
// Stdio tools expose the same fields and apply their configured attach default
// before issuing the strict RPC below.
export const createFields = { ...createParams.shape, attach: flag.optional(), attachOptions: attachOptions.optional() };
const color = z.union([count.max(255), string.regex(/^#[0-9a-f]{6}$/)]);
const row = object({
  wrapped: flag, runs: z.array(object({
    width: z.union([z.literal(1), z.literal(2)]), cells: strings.min(1),
    fg: color.optional(), bg: color.optional(),
    styles: z.array(z.enum(['bold', 'dim', 'italic', 'underline', 'blink', 'inverse', 'invisible',
      'strikethrough', 'overline'])).optional(),
  })),
});
const grid = z.array(row);
const display = {
  revision: count, buffer: z.enum(['normal', 'alternate']),
  cursor: object({ col: count, row: count, visible: flag }),
  modes: object({
    applicationCursorKeys: flag, applicationKeypad: flag, bracketedPaste: flag, sendFocus: flag,
    mouseTracking: z.enum(['none', 'x10', 'vt200', 'drag', 'any']), sgrMouse: flag,
  }),
};
const screen = sessionInfo.extend(display);
const full = screen.extend({ lines: strings });
const delta = { incremental: z.literal(true), baseRevision: count };
const liveDelta = { ...delta, scrollUp: z.int().positive().optional() };
const change = object({ row: count, text: string });
const fullSnapshot = full.extend({ incremental: z.literal(false), history: strings.optional(), grid: grid.optional() });
const snapshot = z.union([
  fullSnapshot,
  screen.extend({ ...liveDelta, changes: z.array(change.extend({ cells: row.optional() })) }),
]);
const richSnapshot = z.union([
  full.extend({ incremental: z.literal(false), grid }),
  screen.extend({ ...liveDelta, changes: z.array(change.extend({ cells: row })) }),
]);
const frame = screen.extend({ rows: strings, grid });
const transition = z.enum(['created', 'closing', 'close-failed', 'exited', 'lost', 'forgotten', 'attached', 'detached', 'view-failed']);
const recordedScreen = object({ ...display, size });
const auditBase = object({
  version: z.literal(1), ...instance, sessionId: uuid, sequence: requestId, previous: requestId.nullable(),
  at: timestamp, generation: count,
});
const actor = { principalId: uuid.nullable(), viewId: uuid.nullable() };
const reason = string.regex(/^[A-Z0-9_]+$/).nullable();
export const auditEntry = z.discriminatedUnion('event', [
  auditBase.extend({ event: z.literal('connection'), action: z.enum(['connected', 'disconnected']), principalId: uuid, connectionId: uuid }),
  auditBase.extend({ event: z.literal('lifecycle'), action: transition, ...actor, reason, exit: sessionInfo.shape.exit }),
  auditBase.extend({ event: z.literal('control'), ...actor, owner: control.shape.owner,
    disconnected: flag, expiresAt: timestamp.nullable() }),
  auditBase.extend({ event: z.literal('privacy'), action: z.enum(['pause', 'resume']), ...actor }),
  auditBase.extend({ event: z.literal('decision'), ...actor, operationId: uuid.nullable(), reason,
    conversationTag: string.regex(/^[0-9a-f]{16}$/).optional(),
    action: z.enum(['acquire', 'renew', 'release', 'expire', 'revoke', 'takeover', 'grant', 'disconnect',
      'input', 'human-input', 'close', 'private', 'secret-use']),
    outcome: z.enum(['accepted', 'rejected', 'cancelled', 'queued', 'sent', 'submitted', 'unknown', 'duplicate']) }),
  auditBase.extend({ event: z.literal('screen'), screen: z.union([
    recordedScreen.extend({ incremental: z.literal(false), lines: strings, grid }),
    recordedScreen.extend({ ...delta, changes: z.array(change.extend({ cells: row })) }),
  ]) }),
]);
const ttlMs = z.int().min(1000).max(3600000).optional();
export const acquireFields = { conversationId, ttlMs, includeSnapshot: flag.optional(), history: historyLines.optional() };
const receipt = object({ submitted: z.literal(true), session: uuid, revision: count, operationId: uuid.optional() });
const operation = target.extend({ operationId: uuid });
// Only requested observations with a known base can return a text patch.
// Existing calls and cache misses still receive the original full screen.
const preferDelta = z.literal(true).optional();
const observationScreen = z.union([full, screen.extend({ ...liveDelta, changes: z.array(change) })]);
const observed = receipt.extend({
  beforeRevision: count, settled: flag.optional(), reason: z.enum(['matched', 'observed', 'quiet', 'session-exited', 'session-lost', 'timeout']), snapshot: observationScreen,
});
const observation = z.union([
  object({ timeoutMs }),
  object({ text: label, timeoutMs, settleQuietMs: z.int().min(100).max(2000).optional() }),
  object({ quietMs: z.int().positive(), timeoutMs }), object({ exit: z.literal(true), timeoutMs }),
]);
const input = target.extend({ conversationId, lease: uuid, generation: count.optional(), operationId: uuid.optional(),
  expectRevision: count.optional(), observe: observation.optional() });
export const inputFields = {
  ...input.shape, line: string.regex(/^[^\r\n]*$/).optional(), text: string.optional(), keys: z.array(label).min(1).optional(),
};
const action = z.union(['line', 'text', 'keys'].map(key => input.extend({ preferDelta, [key]: inputFields[key].unwrap() })));

const eventBase = object({ ...instance, sequence: requestId, sessionId: uuid, viewId: uuid });
export const event = z.discriminatedUnion('event', [
  eventBase.extend({ event: z.literal('control'), control }),
  eventBase.extend({ event: z.literal('exit'), info: sessionInfo }),
  eventBase.extend({ event: z.literal('lost'), info: sessionInfo }),
  eventBase.extend({ event: z.literal('frame'), frame }),
  eventBase.extend({ event: z.literal('screen'), viewId: z.null(), subscriptionId: uuid, info: sessionInfo,
    kind: z.enum(['change', 'control', 'closing', 'close-failed', 'exited', 'lost', 'privacy', 'forgotten']),
    snapshot: richSnapshot.optional() }),
  eventBase.extend({ event: z.literal('detach'), reason: label.optional() }),
  eventBase.extend({ event: z.literal('lifecycle'), viewId: uuid.nullable(), at: timestamp,
    transition }),
]);

// The broker, first-party clients and JSON Schema export use this same table.
function method(params, result) { return { params, result }; }
export const contract = {
  hello: method(object({
    minProtocol: version, maxProtocol: version, requireCapabilities: z.array(label.max(64)).max(64).optional(),
    principalId: uuid, token: label.max(256), role: role.optional(), permissionProfile: string.nullable().optional(),
    lifecycleEvents: flag.optional(),
  }), object({ authenticated: z.literal(true), protocol: z.literal(protocol), ...instance, pid: z.int().positive(), capabilities: methods, access })),
  grant: method(object({ displayName, role: delegatedRole, permissions, ...scope, requireConversation, managed: z.literal(true).optional() }),
    access.extend({ bindingFile: label.optional() })),
  rotate: method(principal, access),
  revoke: method(principal, principal.extend({ revoked: z.literal(true) })),
  ping: method(empty, object({ running: z.literal(true), pid: count, sessions: count, ...instance, health })),
  info: method(empty, info),
  list: method(object({ status: status.optional(), details: z.literal(true).optional(), creationContext: z.literal(true).optional() }),
    z.array(sessionInfo.extend({ viewerCount: count, views: z.array(view),
      createdBy: object({ principalId: uuid, displayName, role }).nullable(),
      captureOutput: flag.optional(), recoveryMs: count.optional(), creationContext: creationContext.optional() }))),
  secret: method(object({ value: label.max(8192), principalId: uuid.optional(),
    purpose: z.literal('create-env').optional(), name: label.optional(), operationId: uuid.optional(),
    ttlMs: z.int().min(1000).max(300000).optional() }), object({ ref: uuid, expiresAt: timestamp })),
  'secret-status': method(object({ ref: uuid }), object({
    state: z.enum(['available', 'revoked', 'expired', 'consumed', 'unknown']), expiresAt: timestamp.nullable(),
  })),
  'revoke-secret': method(object({ ref: uuid }), object({ revoked: z.literal(true) })),
  create: method(z.union([
    createParams.extend({ attach: z.literal(true), attachOptions: attachOptions.optional() }),
    createParams.extend({ attach: z.literal(false).optional() }),
  ]), z.union([
    sessionInfo, sessionInfo.extend({ view: openViewResult.extend({ state: z.literal('attached') }) }),
    sessionInfo.extend({ attachError }),
  ])),
  output: method(target.extend({ after: count.optional(), limit: z.union([z.literal(0), count.min(4).max(262144)]).optional() }),
    target.extend({ capacityBytes: count, first: count, start: count, next: count, end: count,
      gap: flag, more: flag, text: string, status: sessionInfo.shape.status, exit: sessionInfo.shape.exit })),
  snapshot: method(target.extend({ conversationId, since: count.optional(), history: historyLines.optional(),
    structured: flag.optional(), preferDelta }), snapshot),
  subscribe: method(target.extend({ since: count.optional(), preferDelta }), object({ subscriptionId: uuid, snapshot: richSnapshot })),
  unsubscribe: method(object({ subscriptionId: uuid }), object({ unsubscribed: z.literal(true) })),
  logs: method(target.extend({ after: count.optional(), limit: z.int().min(1).max(100).optional(), recording: flag.optional(),
    details: z.literal(true).optional() }),
    object({ status: auditStatus, entries: z.array(auditEntry), next: count, more: flag, gap: flag })),
  wait: method(target.extend({ conversationId, text: label, timeoutMs, afterRevision: count.optional(), preferDelta }),
    object({ matched: flag, reason: z.enum(['matched', 'timeout', 'exited', 'lost']), snapshot: observationScreen })),
  acquire: method(z.union([
    target.extend({ conversationId, agent: label, ttlMs, includeSnapshot: z.literal(false).optional() }),
    target.extend({ conversationId, agent: label, ttlMs, includeSnapshot: z.literal(true), history: historyLines.optional() }),
  ]), object({ session: uuid, lease: uuid, control, snapshot: fullSnapshot.omit({ grid: true }).optional() })),
  renew: method(target.extend({ conversationId, lease: uuid, generation: count, ttlMs }), control),
  release: method(target.extend({ conversationId, lease: uuid }), control),
  input: method(action, z.union([receipt, observed])),
  'operation-status': method(operation.extend({ conversationId }), operation.extend({
    state: z.enum(['queued', 'sent', 'submitted', 'cancelled', 'rejected', 'unknown']),
    reason: label.nullable(), revision: count.nullable(), generation: count.nullable(),
  })),
  open: method(target.extend({ tabOf: uuid.optional(), requestId: label.max(128).optional(), readOnly: flag.optional(),
    autoTakeover }), openViewResult),
  focus: method(viewTarget, object({ viewId: uuid, focused: flag, reason: label })),
  'close-view': method(viewTarget, view),
  attach: method(target.extend({ viewId: uuid.optional(), viewerPid: z.int().positive().optional(), autoTakeover, ...size.shape }),
    object({ frame, primary: flag, viewId: uuid, autoTakeover, readOnly: z.literal(true).optional() })),
  'view-ready': method(viewTarget, view),
  'human-input': method(viewTarget.extend({ text: label, private: flag.optional() }), object({ control })),
  'human-private': method(viewTarget.extend({ active: flag }), control),
  'human-takeover': method(viewTarget, control),
  'human-grant': method(viewTarget, control),
  resize: method(viewTarget.extend(size.shape), size),
  detach: method(viewTarget, object({ detached: z.literal(true) })),
  close: method(target.extend({ conversationId, agent: label.optional(), lease: uuid.optional(), confirm: flag.optional() }),
    sessionInfo.extend({ pending: flag })),
  forget: method(target, object({ session: uuid, forgotten: z.literal(true) })),
  stop: method(empty, object({ stopping: z.literal(true) })),
};
export const methodNames = Object.keys(contract).filter(name => name !== 'hello');
// Dotted names describe behavior or optional fields, never new RPC methods.
export const capabilities = [...methodNames, 'list.details', 'logs.details', 'grant.managed',
  'acquire.conversationId', 'acquire.includeSnapshot', 'input.handoff', 'input.settleQuietMs',
  'create.once', 'wait.fresh', 'close-view.human', 'grant.requireConversation', 'create.conversationId',
  'create.autoAttach', 'create.holdOnExit', 'create.creationContext', 'list.creationContext'];

export function validateRequest(message, brokerInstanceId) {
  requireValue(envelope.safeParse(message).success, 'INVALID_REQUEST', 'Invalid request envelope.');
  const { method, params } = message;
  requireValue(Object.hasOwn(contract, method), 'UNKNOWN_METHOD', 'Unknown bridge method.');
  if (method === 'hello') {
    requireValue(params?.minProtocol !== undefined && params?.maxProtocol !== undefined,
      'UNSUPPORTED_VERSION', 'Specify an explicit protocol version range.');
    // Bound untrusted lists before constructing per-element validation errors.
    requireValue(!Array.isArray(params.requireCapabilities) || params.requireCapabilities.length <= 64,
      'INVALID_PARAMS', 'Too many required capabilities.');
  }
  requireValue(contract[method].params.safeParse(params).success, 'INVALID_PARAMS', 'Invalid method parameters.');
  requireValue(message.brokerInstanceId === undefined || message.brokerInstanceId === brokerInstanceId,
    'STALE_INSTANCE', 'The broker instance changed. Its old sessions cannot be resumed. Check remote work independently.');
  // Equivalent UUID spellings must share the lease, receipt and audit scope.
  return params.conversationId ? { ...params, conversationId: params.conversationId.toLowerCase() } : params;
}

export function negotiate({ minProtocol, maxProtocol, requireCapabilities = [] }, available = capabilities) {
  requireValue(minProtocol <= maxProtocol, 'INVALID_PARAMS', 'Invalid protocol range.');
  requireValue(minProtocol <= protocol && maxProtocol >= protocol,
    'UNSUPPORTED_VERSION', 'No compatible bridge protocol version.');
  requireValue(requireCapabilities.every(name => available.includes(name)),
    'CAPABILITY_UNAVAILABLE', 'A required protocol capability is unavailable.');
}
