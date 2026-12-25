import { randomUUID } from 'node:crypto';
import * as z from 'zod/v4';
import { invoke } from './adapter.js';
import { compactResult } from './compact.js';
import { requireValue } from './errors.js';
import { connectBridge } from './ipc.js';
import { contract, uuid } from './protocol.js';

const DEFAULT_OBSERVE = Object.freeze({ quietMs: 350, timeoutMs: 15000 });
const PASSWORD_PROMPT_PATTERNS = [
  /(?:password|passphrase|pin)\s*:\s*$/i,
  /\[sudo\]\s+password/i,
  /enter\s+(?:password|passphrase|pin)\b.*:\s*$/i,
];

const attachOptionsSchema = z.strictObject({
  tabOf: uuid.optional(),
  readOnly: z.boolean().optional(),
  requestId: z.string().min(1).max(128).optional(),
}).optional();

const observeSchema = z.strictObject({
  quietMs: z.int().positive().optional(),
  text: z.string().min(1).optional(),
  afterEcho: z.boolean().optional(),
  settleQuietMs: z.int().positive().optional(),
  exit: z.literal(true).optional(),
  timeoutMs: contract.wait.params.shape.timeoutMs,
}).optional();

export const terminalOpenSchema = {
  ...contract.create.params.shape,
  remoteTask: z.string().min(1).max(128).optional(),
  target: z.string().min(1).max(255).optional(),
  attach: z.boolean().optional(),
  attachOptions: attachOptionsSchema,
  holdOnExit: z.enum(['never', 'onError', 'always']).optional(),
  acquire: z.boolean().optional(),
  ttlMs: contract.acquire.params.shape.ttlMs,
  includeSnapshot: z.boolean().optional(),
  history: contract.snapshot.params.shape.history,
};

export function terminalRunSchema(session) {
  return {
    session,
    conversationId: uuid.optional(),
    line: z.string().regex(/^[^\r\n]*$/),
    lease: uuid.optional(),
    generation: z.int().nonnegative().optional(),
    expectRevision: z.int().nonnegative().optional(),
    ttlMs: contract.acquire.params.shape.ttlMs,
    observe: observeSchema,
    releaseAfter: z.boolean().optional(),
    operationId: uuid.optional(),
  };
}

export function hasCapability(info, name) {
  if (!info || !name) return false;
  const capabilities = info.capabilities;
  if (Array.isArray(capabilities) && capabilities.includes(name)) return true;
  if (Array.isArray(capabilities?.features) && capabilities.features.includes(name)) return true;
  if (name.startsWith('input.') && Array.isArray(capabilities?.observe)) {
    return capabilities.observe.includes(name.slice('input.'.length));
  }
  return false;
}

function toErrorObject(error) {
  const safe = error?.name === 'BridgeError';
  return {
    code: error?.code || 'BRIDGE_ERROR',
    message: safe && error.message ? error.message : 'Terminal request failed.',
  };
}

function compactControl(control) {
  if (!control) return control;
  return compactResult('create', { control }).control;
}

function compactOpenResult(result) {
  const out = { ...result };
  if (out.session) out.session = compactResult('create', out.session);
  if (out.control) out.control = compactControl(out.control);
  if (out.snapshot) out.snapshot = compactResult('snapshot', out.snapshot);
  return out;
}

function compactRunResult(result) {
  const out = { ...result };
  if (out.control) out.control = compactControl(out.control);
  if (out.snapshot) out.snapshot = compactResult('snapshot', out.snapshot);
  return out;
}

async function defaultCallRpc(method, params, options = {}) {
  if (method === 'info' && options.autoStart) {
    const { role, signal } = options;
    requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
    const client = await connectBridge({ role, autoStart: true });
    const cancel = () => client.close();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      requireValue(!signal?.aborted, 'DISCONNECTED', 'Cancelled before submission.');
      const info = await client.request('info');
      info.capabilities.features = client.hello.capabilities.filter(name => name.includes('.'));
      info.transport = client.sshHost ? 'ssh' : 'local';
      if (client.sshHost) info.sshHost = client.sshHost;
      return info;
    } finally {
      signal?.removeEventListener('abort', cancel);
      client.close();
    }
  }
  return invoke(method, params, { ...options, compact: false });
}

function extractPromptCandidates(snapshot) {
  const lines = Array.isArray(snapshot?.lines) ? snapshot.lines : [];
  const candidates = [];
  const cursorRow = snapshot?.cursor?.row;
  if (Number.isInteger(cursorRow) && cursorRow >= 0 && cursorRow < lines.length) {
    const cursorLine = lines[cursorRow].trim();
    if (cursorLine) candidates.push(cursorLine);
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (trimmed) {
      if (!candidates.includes(trimmed)) candidates.push(trimmed);
      break;
    }
  }
  return candidates;
}

export function inspectScreenSafety(snapshot) {
  if (!snapshot) return null;
  if (snapshot.status && snapshot.status !== 'running') {
    const code = snapshot.status === 'exited' ? 'SESSION_EXITED'
      : snapshot.status === 'lost' ? 'SESSION_LOST' : 'SESSION_NOT_RUNNING';
    return {
      code,
      message: `Terminal session is not running (status=${snapshot.status}).`,
    };
  }
  if (snapshot.buffer === 'alternate' || snapshot.modes?.alternate === true) {
    return {
      code: 'ALTERNATE_BUFFER',
      message: 'Refusing terminal_run on an alternate screen buffer (full-screen TUI active). Inspect the snapshot or use terminal_input explicitly.',
    };
  }
  for (const line of extractPromptCandidates(snapshot)) {
    if (PASSWORD_PROMPT_PATTERNS.some(pattern => pattern.test(line))) {
      return {
        code: 'PASSWORD_PROMPT',
        message: 'Refusing terminal_run at a detected password or passphrase prompt. Hand off to a human for private entry.',
      };
    }
  }
  return null;
}

function pickDefined(source, keys) {
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

function prepareObserve(observe, info) {
  if (observe === undefined) return { observe: { ...DEFAULT_OBSERVE } };
  if (observe.afterEcho === true && !hasCapability(info, 'input.afterEcho')) {
    return {
      error: {
        code: 'UNSUPPORTED_CAPABILITY',
        message: 'The broker does not advertise input.afterEcho. Omit afterEcho or upgrade the broker.',
      },
    };
  }
  if (observe.settleQuietMs !== undefined && !hasCapability(info, 'input.settleQuietMs')) {
    return {
      error: {
        code: 'UNSUPPORTED_CAPABILITY',
        message: 'The broker does not advertise input.settleQuietMs. Omit settleQuietMs or upgrade the broker.',
      },
    };
  }
  const out = pickDefined(observe, ['quietMs', 'text', 'exit', 'timeoutMs']);
  if (observe.afterEcho !== undefined && hasCapability(info, 'input.afterEcho')) {
    out.afterEcho = observe.afterEcho;
  }
  if (observe.settleQuietMs !== undefined && hasCapability(info, 'input.settleQuietMs')) {
    out.settleQuietMs = observe.settleQuietMs;
  }
  return { observe: out };
}

export async function terminalOpen(params = {}, context = {}) {
  const {
    callRpc = defaultCallRpc,
    role = 'agent',
    agent,
    compact = false,
    signal,
    defaultCwd = process.env.VTB_SSH_HOST ? undefined : process.cwd(),
  } = context;

  let info = await callRpc('info', {}, { role, signal });
  if (!info?.brokerRunning) {
    info = await callRpc('info', {}, { role, autoStart: true, signal });
  }
  const wantAttach = params.attach !== false;
  const attachRequestId = params.attachOptions?.requestId
    ?? (params.operationId ? `create:${params.operationId}` : randomUUID());

  const createParams = pickDefined(params, [
    'name', 'program', 'args', 'cwd', 'cols', 'rows', 'envRefs', 'wsl', 'operationId', 'captureOutput', 'conversationId',
  ]);
  if (!createParams.cwd && defaultCwd !== undefined) createParams.cwd = defaultCwd;

  const hasAutoAttach = hasCapability(info, 'create.autoAttach');
  if (hasAutoAttach) {
    createParams.attach = wantAttach;
    if (wantAttach) {
      createParams.attachOptions = {
        ...pickDefined(params.attachOptions || {}, ['tabOf', 'readOnly']),
        requestId: attachRequestId,
      };
    }
  }
  if (params.holdOnExit !== undefined && hasCapability(info, 'create.holdOnExit')) {
    createParams.holdOnExit = params.holdOnExit;
  }
  if (hasCapability(info, 'list.context')) {
    if (params.remoteTask !== undefined) createParams.remoteTask = params.remoteTask;
    if (params.target !== undefined) createParams.target = params.target;
  }

  const created = await callRpc('create', createParams, { role, autoStart: true, signal });
  let session;
  let view;
  let attachError;
  if (created && typeof created.session === 'object' && created.session && !created.id) {
    session = created.session;
    view = created.view;
    attachError = created.attachError;
  } else {
    const { view: createdView, attachError: createdAttachError, ...sessionFields } = created;
    session = sessionFields;
    view = createdView;
    attachError = createdAttachError;
  }
  if (!attachError && view?.state === 'failed') {
    attachError = {
      code: view.reason || 'ATTACH_FAILED',
      message: `Failed to attach terminal view (${view.reason || 'failed'}).`,
    };
  }

  // Partial-success invariant: never kill or rollback the created PTY if attach fails.
  if (wantAttach && !hasAutoAttach) {
    const openParams = {
      session: session.id,
      requestId: attachRequestId,
      ...pickDefined(params.attachOptions || {}, ['tabOf', 'readOnly']),
    };
    try {
      const opened = await callRpc('open', openParams, { role, timeoutMs: 16000, signal });
      view = opened;
      if (opened?.state === 'failed') {
        attachError = {
          code: opened.reason || 'ATTACH_FAILED',
          message: `Failed to attach terminal view (${opened.reason || 'failed'}).`,
        };
      }
    } catch (error) {
      attachError = toErrorObject(error);
    }
  }

  let lease;
  let generation;
  let control;
  let snapshot;
  let acquireError;
  if (params.acquire === true) {
    const wantSnapshot = params.includeSnapshot !== false;
    const inlineSnapshot = wantSnapshot && hasCapability(info, 'acquire.includeSnapshot');
    const acquireParams = {
      session: session.id,
      agent,
      ...pickDefined(params, ['conversationId', 'ttlMs']),
      ...(inlineSnapshot ? {
        includeSnapshot: true,
        ...(params.history !== undefined ? { history: params.history } : {}),
      } : {}),
    };
    try {
      const acquired = await callRpc('acquire', acquireParams, { role, signal });
      lease = acquired.lease;
      control = acquired.control;
      generation = acquired.control?.generation;
      if (acquired.snapshot !== undefined) {
        snapshot = acquired.snapshot;
      } else if (wantSnapshot) {
        snapshot = await callRpc('snapshot', {
          session: session.id,
          ...pickDefined(params, ['conversationId', 'history']),
        }, { role, signal });
      }
    } catch (error) {
      acquireError = toErrorObject(error);
    }
  }

  const result = {
    session,
    ...(view !== undefined ? { view } : {}),
    ...(attachError !== undefined ? { attachError } : {}),
    ...(lease !== undefined ? { lease } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(control !== undefined ? { control } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
    ...(acquireError !== undefined ? { acquireError } : {}),
  };
  return compact ? compactOpenResult(result) : result;
}

export async function terminalRun(params = {}, context = {}) {
  const {
    callRpc = defaultCallRpc,
    role = 'agent',
    agent,
    compact = false,
    signal,
  } = context;

  const format = result => (compact ? compactRunResult(result) : result);
  const info = await callRpc('info', {}, { role, signal });

  const prepared = prepareObserve(params.observe, info);
  if (prepared.error) {
    return format({
      ok: false,
      ...prepared.error,
      session: params.session,
      released: false,
    });
  }
  const observe = prepared.observe;

  let sessionId = params.session;
  let lease = params.lease;
  let generation = params.generation;
  let control;
  let snapshot;
  let autoAcquired = false;

  const tryReleaseAuto = async () => {
    if (!autoAcquired || params.releaseAfter !== true || !lease) return false;
    try {
      control = await callRpc('release', {
        session: sessionId,
        lease,
        ...pickDefined(params, ['conversationId']),
      }, { role, signal });
      return true;
    } catch {
      return false;
    }
  };

  if (!lease) {
    const inlineSnapshot = hasCapability(info, 'acquire.includeSnapshot');
    const acquireParams = {
      session: sessionId,
      agent,
      ...pickDefined(params, ['conversationId', 'ttlMs']),
      ...(inlineSnapshot ? { includeSnapshot: true } : {}),
    };
    let acquired;
    try {
      acquired = await callRpc('acquire', acquireParams, { role, signal });
    } catch (error) {
      return format({
        ok: false,
        ...toErrorObject(error),
        session: sessionId,
        released: false,
      });
    }
    autoAcquired = true;
    sessionId = acquired.session || sessionId;
    lease = acquired.lease;
    control = acquired.control;
    generation = params.generation ?? acquired.control?.generation;
    if (acquired.snapshot !== undefined) {
      snapshot = acquired.snapshot;
    } else {
      try {
        snapshot = await callRpc('snapshot', {
          session: sessionId,
          ...pickDefined(params, ['conversationId']),
        }, { role, signal });
      } catch (error) {
        const err = toErrorObject(error);
        const skipRelease = ['PRIVATE_SESSION', 'PRIVATE_RESIDUE', 'LEASE_REVOKED', 'HUMAN_CONTROL', 'HUMAN_CONTROLLED'].includes(err.code);
        const released = skipRelease ? false : await tryReleaseAuto();
        return format({
          ok: false,
          ...err,
          session: sessionId,
          released,
          ...(released ? {} : { lease }),
          ...(generation !== undefined ? { generation } : {}),
        });
      }
    }
  } else if (params.expectRevision === undefined) {
    try {
      snapshot = await callRpc('snapshot', {
        session: sessionId,
        ...pickDefined(params, ['conversationId']),
      }, { role, signal });
      sessionId = snapshot.id || sessionId;
    } catch (error) {
      return format({
        ok: false,
        ...toErrorObject(error),
        session: sessionId,
        lease,
        ...(generation !== undefined ? { generation } : {}),
        released: false,
      });
    }
  }

  if (snapshot) {
    sessionId = snapshot.id || sessionId;
    const unsafe = inspectScreenSafety(snapshot);
    if (unsafe) {
      const released = await tryReleaseAuto();
      return format({
        ok: false,
        ...unsafe,
        session: sessionId,
        revision: snapshot.revision,
        snapshot,
        released,
        ...(released ? {} : { lease }),
        ...(generation !== undefined ? { generation } : {}),
      });
    }
  }

  const expectRevision = params.expectRevision ?? snapshot?.revision;
  const inputParams = {
    session: sessionId,
    lease,
    line: params.line,
    observe,
    ...pickDefined(params, ['conversationId', 'operationId']),
    ...(generation !== undefined ? { generation } : {}),
    ...(expectRevision !== undefined ? { expectRevision } : {}),
  };

  let inputResult;
  try {
    inputResult = await callRpc('input', inputParams, {
      role,
      signal,
      timeoutMs: (observe.timeoutMs ?? 10000) + 3000,
    });
  } catch (error) {
    const err = toErrorObject(error);
    let outcomeSnapshot = snapshot;
    if (['PRIVATE_SESSION', 'PRIVATE_RESIDUE'].includes(err.code)) {
      outcomeSnapshot = undefined;
    } else if (!outcomeSnapshot && !['DISCONNECTED', 'REQUEST_TIMEOUT'].includes(err.code)) {
      try {
        outcomeSnapshot = await callRpc('snapshot', {
          session: sessionId,
          ...pickDefined(params, ['conversationId']),
        }, { role, signal });
      } catch { /* preserve original input error */ }
    }
    return format({
      ok: false,
      ...err,
      session: sessionId,
      ...(params.operationId !== undefined ? { operationId: params.operationId } : {}),
      ...(outcomeSnapshot !== undefined ? { revision: outcomeSnapshot.revision, snapshot: outcomeSnapshot } : {}),
      lease,
      ...(generation !== undefined ? { generation } : {}),
      released: false,
    });
  }

  sessionId = inputResult.session || sessionId;
  const reason = inputResult.reason;

  if (reason === 'timeout') {
    return format({
      ok: false,
      code: 'TIMEOUT',
      message: 'Input was submitted, but observation timed out before settling. Lease preserved; inspect the screen before retrying.',
      session: sessionId,
      submitted: true,
      reason,
      ...(inputResult.beforeRevision !== undefined ? { beforeRevision: inputResult.beforeRevision } : {}),
      revision: inputResult.revision,
      ...(inputResult.operationId !== undefined ? { operationId: inputResult.operationId } : {}),
      ...(inputResult.snapshot !== undefined ? { snapshot: inputResult.snapshot } : {}),
      lease,
      ...(generation !== undefined ? { generation } : {}),
      released: false,
    });
  }

  if (reason === 'session-lost') {
    return format({
      ok: false,
      code: 'SESSION_LOST',
      message: 'The terminal session was lost while observing input.',
      session: sessionId,
      submitted: true,
      reason,
      ...(inputResult.beforeRevision !== undefined ? { beforeRevision: inputResult.beforeRevision } : {}),
      revision: inputResult.revision,
      ...(inputResult.operationId !== undefined ? { operationId: inputResult.operationId } : {}),
      ...(inputResult.snapshot !== undefined ? { snapshot: inputResult.snapshot } : {}),
      lease,
      ...(generation !== undefined ? { generation } : {}),
      released: false,
    });
  }

  if (reason === 'session-exited') {
    return format({
      ok: true,
      session: sessionId,
      submitted: true,
      reason,
      ...(inputResult.beforeRevision !== undefined ? { beforeRevision: inputResult.beforeRevision } : {}),
      revision: inputResult.revision,
      ...(inputResult.operationId !== undefined ? { operationId: inputResult.operationId } : {}),
      ...(inputResult.snapshot !== undefined ? { snapshot: inputResult.snapshot } : {}),
      released: false,
    });
  }

  let released = false;
  let releaseError;
  if (params.releaseAfter === true) {
    try {
      control = await callRpc('release', {
        session: sessionId,
        lease,
        ...pickDefined(params, ['conversationId']),
      }, { role, signal });
      released = true;
    } catch (error) {
      releaseError = toErrorObject(error);
    }
  }

  return format({
    ok: true,
    session: sessionId,
    submitted: true,
    ...(reason !== undefined ? { reason } : {}),
    ...(inputResult.beforeRevision !== undefined ? { beforeRevision: inputResult.beforeRevision } : {}),
    revision: inputResult.revision,
    ...(inputResult.operationId !== undefined ? { operationId: inputResult.operationId } : {}),
    ...(inputResult.snapshot !== undefined ? { snapshot: inputResult.snapshot } : {}),
    released,
    ...(released ? {} : { lease, ...(generation !== undefined ? { generation } : {}) }),
    ...(control !== undefined ? { control } : {}),
    ...(releaseError !== undefined ? { releaseError } : {}),
  });
}
