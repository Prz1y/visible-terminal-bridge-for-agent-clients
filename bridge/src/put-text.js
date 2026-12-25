import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import * as z from 'zod/v4';
import { BridgeError, requireValue } from './errors.js';
import { connectBridge, resolveSession } from './ipc.js';
import { uuid } from './protocol.js';

export const MAX_CONTENT_BYTES = 256 * 1024;
export const MIN_CHUNK_BYTES = 512;
export const MAX_CHUNK_BYTES = 2048;
export const DEFAULT_CHUNK_BYTES = 1500;
export const MAX_LINE_BYTES = 3072;
export const DEFAULT_TIMEOUT_MS = 30000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 300000;
const MAX_QUOTED_PATH_BYTES = 600;
const PREFLIGHT_CAP_MS = 5000;
const MODE_RE = /^[0-7]{3,4}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export const putTextInputSchema = {
  session: z.string().min(1),
  conversationId: uuid.optional(),
  lease: uuid,
  generation: z.int().nonnegative().optional(),
  expectRevision: z.int().nonnegative().optional(),
  remotePath: z.string().min(1),
  content: z.string(),
  eol: z.enum(['lf', 'preserve']).optional(),
  mode: z.string().regex(MODE_RE).optional(),
  verifySyntax: z.enum(['bash', 'sh', 'python3', 'none']).optional(),
  mkdirp: z.boolean().optional(),
  chunkBytes: z.int().min(MIN_CHUNK_BYTES).max(MAX_CHUNK_BYTES).optional(),
  operationId: z.string().min(1).max(128).optional(),
  timeoutMs: z.int().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS).optional(),
};

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function validateRemotePath(remotePath) {
  requireValue(typeof remotePath === 'string' && remotePath.length > 1,
    'INVALID_PATH', 'remotePath must be a nonempty POSIX absolute file path.');
  requireValue(remotePath.startsWith('/'),
    'INVALID_PATH', 'remotePath must be a POSIX absolute path starting with "/".');
  requireValue(!remotePath.endsWith('/'),
    'INVALID_PATH', 'remotePath must name a file, not a directory.');
  requireValue(!CONTROL_CHAR_RE.test(remotePath),
    'INVALID_PATH', 'remotePath must not contain NUL, newlines, CR, or control characters.');
  requireValue(Buffer.byteLength(shellQuote(remotePath), 'utf8') <= MAX_QUOTED_PATH_BYTES,
    'INVALID_PATH', 'remotePath exceeds the maximum supported path length.');
}

// Derive a deterministic RFC 4122 UUIDv5-shaped identifier so broker
// contract.input.params (which requires z.uuid()) accepts per-step IDs.
export function deriveOperationId(operationId, step) {
  const hash = createHash('sha256').update(`${operationId}:${step}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function assertLineBudget(line) {
  requireValue(Buffer.byteLength(line, 'utf8') < MAX_LINE_BYTES,
    'LINE_TOO_LONG', 'Generated terminal command exceeds the safe POSIX line limit (<3072 bytes).');
}

function makeHexId(operationId, step, byteLength) {
  if (operationId) {
    return createHash('sha256').update(`${operationId}:id:${step}`).digest('hex').slice(0, byteLength * 2);
  }
  return randomBytes(byteLength).toString('hex');
}

function stepMarker(operationId, step) {
  const hex = makeHexId(operationId, step, 6);
  return [hex.slice(0, 6), hex.slice(6, 12)];
}

function parseExitCode(lines, tag) {
  const joined = (lines || []).join('');
  const match = joined.match(new RegExp(`__VTB_RC_(\\d+)_${tag}__`));
  return match ? Number(match[1]) : null;
}

function reasonToError(reason, phase) {
  if (reason === 'session-exited') return { code: 'SESSION_EXITED', message: `Session exited during ${phase}.` };
  if (reason === 'session-lost') return { code: 'SESSION_LOST', message: `Session was lost during ${phase}.` };
  return { code: 'TIMEOUT', message: `Timed out waiting for shell response during ${phase}.` };
}

function sanitizeErrorSnippet(lines, { startMarker, endMarker, tmpB64, tmpDec, remotePath, normalizedContent, chunkList }) {
  if (!Array.isArray(lines) || !lines.length) return '';
  const endIdx = lines.findLastIndex(line => line.includes(endMarker));
  const sliceEnd = endIdx >= 0 ? endIdx : lines.length;
  let sliceStart = 0;
  if (startMarker) {
    const startIdx = lines.findLastIndex((line, idx) => idx < sliceEnd && line.includes(startMarker));
    if (startIdx >= 0) sliceStart = startIdx + 1;
    else sliceStart = Math.max(0, sliceEnd - 6);
  } else {
    sliceStart = Math.max(0, sliceEnd - 6);
  }

  // Build leak filters so no script line or base64 chunk can leak into error output.
  const secretLines = new Set(
    normalizedContent.split('\n').map(l => l.trim()).filter(l => l.length >= 4),
  );
  const b64Probes = chunkList.map(c => c.slice(0, 24)).filter(p => p.length >= 16);

  const collected = [];
  for (let i = sliceStart; i < sliceEnd; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    if (raw.includes('__VTB_') || raw.includes('base64 -d') || raw.includes('sha256sum')) continue;
    if (b64Probes.some(probe => raw.includes(probe))) continue;
    let scrubbed = raw.replaceAll(tmpDec, remotePath).replaceAll(tmpB64, remotePath);
    if (secretLines.has(raw) || (raw.length >= 8 && [...secretLines].some(sl => sl.includes(raw) || (sl.length >= 8 && raw.includes(sl))))) {
      scrubbed = '[redacted source line]';
    }
    collected.push(scrubbed);
    if (collected.length >= 5) break;
  }
  const joined = collected.join('\n');
  return joined.length > 400 ? joined.slice(0, 400) + '...' : joined;
}

function validateAndPrepare(params) {
  requireValue(params && typeof params === 'object' && !Array.isArray(params),
    'INVALID_PARAMS', 'Invalid put_text parameters.');
  const {
    session,
    conversationId,
    lease,
    generation,
    expectRevision,
    remotePath,
    content,
    eol = 'lf',
    mode,
    verifySyntax = 'none',
    mkdirp = false,
    chunkBytes = DEFAULT_CHUNK_BYTES,
    operationId,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = params;

  requireValue(typeof session === 'string' && session.length > 0,
    'INVALID_PARAMS', 'session must be a nonempty string.');
  requireValue(typeof lease === 'string' && lease.length > 0,
    'INVALID_PARAMS', 'lease is required.');
  requireValue(conversationId === undefined || (typeof conversationId === 'string' && conversationId.length > 0),
    'INVALID_PARAMS', 'conversationId must be a nonempty string.');
  requireValue(generation === undefined || (Number.isInteger(generation) && generation >= 0),
    'INVALID_PARAMS', 'generation must be a non-negative integer.');
  requireValue(expectRevision === undefined || (Number.isInteger(expectRevision) && expectRevision >= 0),
    'INVALID_PARAMS', 'expectRevision must be a non-negative integer.');
  validateRemotePath(remotePath);
  requireValue(typeof content === 'string',
    'INVALID_PARAMS', 'content must be a string.');
  requireValue(eol === 'lf' || eol === 'preserve',
    'INVALID_PARAMS', 'eol must be "lf" or "preserve".');
  requireValue(mode === undefined || (typeof mode === 'string' && MODE_RE.test(mode)),
    'INVALID_MODE', 'mode must match /^[0-7]{3,4}$/.');
  requireValue(['bash', 'sh', 'python3', 'none'].includes(verifySyntax),
    'INVALID_PARAMS', 'verifySyntax must be one of "bash", "sh", "python3", or "none".');
  requireValue(typeof mkdirp === 'boolean',
    'INVALID_PARAMS', 'mkdirp must be a boolean.');
  requireValue(Number.isInteger(chunkBytes) && chunkBytes >= MIN_CHUNK_BYTES && chunkBytes <= MAX_CHUNK_BYTES,
    'INVALID_PARAMS', `chunkBytes must be an integer between ${MIN_CHUNK_BYTES} and ${MAX_CHUNK_BYTES}.`);
  requireValue(operationId === undefined || (typeof operationId === 'string' && operationId.length > 0 && operationId.length <= 128),
    'INVALID_PARAMS', 'operationId must be a nonempty string up to 128 characters.');
  requireValue(Number.isInteger(timeoutMs) && timeoutMs >= MIN_TIMEOUT_MS && timeoutMs <= MAX_TIMEOUT_MS,
    'INVALID_PARAMS', `timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`);

  const normalizedContent = eol === 'lf' ? content.replaceAll('\r\n', '\n') : content;
  const payload = Buffer.from(normalizedContent, 'utf8');
  const bytes = payload.length;
  requireValue(bytes <= MAX_CONTENT_BYTES, 'PAYLOAD_TOO_LARGE',
    `Content size (${bytes} bytes) exceeds the 256 KiB (${MAX_CONTENT_BYTES} bytes) PTY transfer limit. Use scp with holdOnExit: "always" or a controlled LAN HTTP transfer instead.`);

  const sha256 = createHash('sha256').update(payload).digest('hex');
  const base64 = payload.toString('base64');
  const chunkList = [];
  for (let offset = 0; offset < base64.length; offset += chunkBytes) {
    chunkList.push(base64.slice(offset, offset + chunkBytes));
  }

  return {
    session, conversationId, lease, generation, expectRevision, remotePath,
    normalizedContent, bytes, sha256, chunkList, eol, mode, verifySyntax,
    mkdirp, chunkBytes, operationId, timeoutMs,
  };
}

function buildFinalizeCommand({ tmpB64, tmpDec, remotePath, sha256, verifySyntax, mode, s1, s2 }) {
  const qB64 = shellQuote(tmpB64);
  const qDec = shellQuote(tmpDec);
  const qTarget = shellQuote(remotePath);
  const cleanup = 'rm -f -- "$_b" "$_d"';

  let syntaxPart = '';
  if (verifySyntax !== 'none') {
    const checkCmd = verifySyntax === 'bash'
      ? 'bash -n -- "$_d"'
      : verifySyntax === 'sh'
        ? 'sh -n -- "$_d"'
        : '{ PYTHONPYCACHEPREFIX="$_d.pyc" python3 -m py_compile "$_d"; _pr=$?; rm -rf -- "$_d.pyc"; [ "$_pr" -eq 0 ]; }';
    syntaxPart = `printf '__VTB_SYN_B_%s__\\n' '${s1}'; ${checkCmd} || { ${cleanup}; printf '__VTB_F_SYN_%s%s__\\n' '${s1}' '${s2}'; exit 1; }; `;
  }

  const chmodPart = mode
    ? `chmod ${mode} -- "$_d" || { ${cleanup}; printf '__VTB_F_MOD_%s%s__\\n' '${s1}' '${s2}'; exit 1; }; `
    : '';

  const line = `( _b=${qB64}; _d=${qDec}; _t=${qTarget}; ` +
    `(base64 -d < "$_b" 2>/dev/null || base64 -D < "$_b" 2>/dev/null) > "$_d" || { ${cleanup}; printf '__VTB_F_DEC_%s%s__\\n' '${s1}' '${s2}'; exit 1; }; ` +
    `_h=$(sha256sum < "$_d" 2>/dev/null || shasum -a 256 < "$_d" 2>/dev/null); _h=\${_h%%[[:space:]]*}; ` +
    `[ "$_h" = '${sha256}' ] || { ${cleanup}; printf '__VTB_H_%s__\\n__VTB_F_SHA_%s%s__\\n' "$_h" '${s1}' '${s2}'; exit 1; }; ` +
    `${syntaxPart}${chmodPart}` +
    `mv -f -- "$_d" "$_t" || { ${cleanup}; printf '__VTB_F_MV_%s%s__\\n' '${s1}' '${s2}'; exit 1; }; ` +
    `${cleanup}; printf '__VTB_F_OK_%s%s__\\n' '${s1}' '${s2}' )`;

  assertLineBudget(line);
  return line;
}

export async function putText(params, options = {}) {
  let prepared;
  try {
    prepared = validateAndPrepare(params);
  } catch (error) {
    return {
      ok: false,
      code: error.code || 'INVALID_PARAMS',
      message: error.name === 'BridgeError' ? error.message : 'Invalid put_text parameters.',
      ...(typeof params?.remotePath === 'string' ? { remotePath: params.remotePath } : {}),
    };
  }

  const {
    session: rawSession,
    conversationId,
    lease,
    generation,
    expectRevision,
    remotePath,
    normalizedContent,
    bytes,
    sha256,
    chunkList,
    mode,
    verifySyntax,
    mkdirp,
    operationId,
    timeoutMs,
  } = prepared;

  const chunks = chunkList.length;
  const meta = { remotePath, bytes, sha256, chunks };
  const deadline = performance.now() + timeoutMs;
  const remainingMs = () => Math.floor(deadline - performance.now());
  const signal = options.signal;
  const injectedClient = options.client;

  let client = injectedClient;
  let ownedClient = false;
  const cancel = () => { if (ownedClient) client?.close(); };
  signal?.addEventListener('abort', cancel, { once: true });

  try {
    if (signal?.aborted) {
      return { ok: false, code: 'DISCONNECTED', message: 'Cancelled before submission.', ...meta };
    }

    if (!client) {
      client = await connectBridge({ role: options.role ?? 'agent' });
      ownedClient = true;
      const caps = client.hello?.capabilities || [];
      for (const required of ['snapshot', 'input', 'input.handoff', 'wait.fresh']) {
        requireValue(caps.includes(required), 'CAPABILITY_UNAVAILABLE',
          `The broker lacks ${required}. Use a matching build.`);
      }
    }

    const session = uuid.safeParse(rawSession).success
      ? rawSession
      : await resolveSession(client, rawSession);

    // Step 2a: Verify session state and screen readiness before sending any bytes.
    const snapTimeout = Math.max(1000, Math.min(10000, remainingMs()));
    const snap = await client.request('snapshot', {
      session,
      ...(conversationId && { conversationId }),
    }, snapTimeout);

    if (snap.status !== 'running') {
      const code = snap.status === 'lost' ? 'SESSION_LOST' : snap.status === 'closing' ? 'SESSION_CLOSING' : 'SESSION_EXITED';
      return { ok: false, code, message: `Session is not running (status=${snap.status}).`, ...meta };
    }
    if (snap.buffer === 'alternate' || Boolean(snap.modes?.alternate)) {
      return {
        ok: false,
        code: 'ALTERNATE_BUFFER',
        message: 'Terminal is in alternate screen buffer (e.g. vim/less/top); refusing to deliver file.',
        ...meta,
      };
    }
    if (snap.private || snap.control?.private) {
      return { ok: false, code: 'PRIVATE_SESSION', message: 'Session is in private mode.', ...meta };
    }
    if (snap.control?.owner === 'human') {
      return { ok: false, code: 'HUMAN_CONTROL', message: 'The human has control. Wait for an explicit handoff.', ...meta };
    }
    if (snap.control?.owner !== 'agent') {
      return { ok: false, code: 'LEASE_REVOKED', message: 'The agent input lease is no longer valid.', ...meta };
    }
    if (generation !== undefined && snap.control?.generation !== generation) {
      return { ok: false, code: 'LEASE_REVOKED', message: 'The agent input lease generation does not match.', ...meta };
    }
    if (expectRevision !== undefined && snap.revision !== expectRevision) {
      return { ok: false, code: 'SCREEN_CHANGED', message: 'The screen changed. Read it again before sending input.', ...meta };
    }

    const effectiveGeneration = generation ?? snap.control?.generation;

    const sendObserved = async (line, expectedText, stepKey, { stepExpectRevision, capMs } = {}) => {
      assertLineBudget(line);
      if (signal?.aborted) {
        throw new BridgeError('DISCONNECTED', 'Cancelled before submission.');
      }
      const left = remainingMs();
      requireValue(left > 0, 'TIMEOUT', 'Operation timed out before completing transfer.');
      const observeTimeout = Math.max(1, Math.min(capMs ?? left, left));
      const req = {
        session,
        ...(conversationId && { conversationId }),
        lease,
        ...(effectiveGeneration !== undefined && { generation: effectiveGeneration }),
        ...(stepExpectRevision !== undefined && { expectRevision: stepExpectRevision }),
        ...(operationId && { operationId: deriveOperationId(operationId, stepKey) }),
        line,
        observe: { text: expectedText, timeoutMs: observeTimeout },
      };
      return client.request('input', req, observeTimeout + 3000);
    };

    // Step 2b: Echo-immune split-quote preflight probe for an idle POSIX shell.
    const probeId = makeHexId(operationId, 'preflight', 6);
    const preflightLine = `printf '__VTB_PT_%s__\\n' '${probeId}'`;
    const preflightResult = await sendObserved(preflightLine, `__VTB_PT_${probeId}__`, 'preflight', {
      stepExpectRevision: expectRevision,
      capMs: Math.min(PREFLIGHT_CAP_MS, Math.max(1000, Math.floor(timeoutMs / 2))),
    });
    if (preflightResult.reason !== 'matched') {
      if (preflightResult.reason === 'session-exited' || preflightResult.reason === 'session-lost') {
        const err = reasonToError(preflightResult.reason, 'preflight check');
        return { ok: false, ...err, ...meta };
      }
      return {
        ok: false,
        code: 'SHELL_NOT_READY',
        message: 'Preflight check failed: terminal did not respond as an idle POSIX shell. No temp files were created.',
        ...meta,
      };
    }

    // Step 3: Optional mkdir -p for parent directory.
    if (mkdirp) {
      const parentDir = path.posix.dirname(remotePath);
      if (parentDir && parentDir !== '/' && parentDir !== '.') {
        const [m1, m2] = stepMarker(operationId, 'mkdir');
        const mTag = m1 + m2;
        const mkdirLine = `mkdir -p -- ${shellQuote(parentDir)}; printf '__VTB_RC_%d_%s%s__\\n' "$?" '${m1}' '${m2}'`;
        const mkRes = await sendObserved(mkdirLine, `${mTag}__`, 'mkdir');
        if (mkRes.reason !== 'matched') {
          return { ok: false, ...reasonToError(mkRes.reason, 'mkdirp'), ...meta };
        }
        const rc = parseExitCode(mkRes.snapshot?.lines, mTag);
        if (rc !== 0) {
          return {
            ok: false,
            code: 'MKDIR_FAILED',
            message: `Failed to create parent directory (exit code ${rc ?? 'unknown'}).`,
            ...meta,
          };
        }
      }
    }

    // Step 4: Truncate temp base64 file, then append chunks with immediate interruption invariant.
    const shortId = makeHexId(operationId, 'tmp', 4);
    const tmpB64 = `${remotePath}.vtb-tmp.${shortId}`;
    const tmpDec = `${remotePath}.vtb-dec.${shortId}`;
    const qTmpB64 = shellQuote(tmpB64);

    {
      const [t1, t2] = stepMarker(operationId, 'trunc');
      const tTag = t1 + t2;
      const truncLine = `: > ${qTmpB64}; printf '__VTB_RC_%d_%s%s__\\n' "$?" '${t1}' '${t2}'`;
      let truncRes;
      try {
        truncRes = await sendObserved(truncLine, `${tTag}__`, 'trunc');
      } catch (error) {
        return {
          ok: false,
          code: error.code || 'BRIDGE_ERROR',
          message: error.name === 'BridgeError' ? error.message : 'Terminal input failed before chunk transmission.',
          interruptedAtChunk: 0,
          ...meta,
        };
      }
      if (truncRes.reason !== 'matched') {
        return {
          ok: false,
          ...reasonToError(truncRes.reason, 'temp file initialization'),
          interruptedAtChunk: 0,
          ...meta,
        };
      }
      const rc = parseExitCode(truncRes.snapshot?.lines, tTag);
      if (rc !== 0) {
        return {
          ok: false,
          code: 'TEMP_FILE_FAILED',
          message: `Failed to initialize temporary file (exit code ${rc ?? 'unknown'}).`,
          interruptedAtChunk: 0,
          ...meta,
        };
      }
    }

    for (let i = 0; i < chunks; i++) {
      const [c1, c2] = stepMarker(operationId, `c${i}`);
      const cTag = c1 + c2;
      const chunkLine = `printf '%s' '${chunkList[i]}' >> ${qTmpB64}; printf '__VTB_RC_%d_%s%s__\\n' "$?" '${c1}' '${c2}'`;
      let chunkRes;
      try {
        chunkRes = await sendObserved(chunkLine, `${cTag}__`, `c${i}`);
      } catch (error) {
        // Immediate interruption invariant: NEVER send further chunks or cleanup keystrokes.
        return {
          ok: false,
          code: error.code || 'BRIDGE_ERROR',
          message: error.name === 'BridgeError' ? error.message : `Terminal input failed at chunk ${i}.`,
          interruptedAtChunk: i,
          ...meta,
        };
      }
      if (chunkRes.reason !== 'matched') {
        return {
          ok: false,
          ...reasonToError(chunkRes.reason, `chunk ${i}`),
          interruptedAtChunk: i,
          ...meta,
        };
      }
      const rc = parseExitCode(chunkRes.snapshot?.lines, cTag);
      if (rc !== 0) {
        // Lease is still held and shell responded; attempt best-effort temp cleanup.
        const stillHeld = chunkRes.snapshot?.control?.owner === 'agent' &&
          (effectiveGeneration === undefined || chunkRes.snapshot?.control?.generation === effectiveGeneration);
        if (stillHeld && !signal?.aborted && remainingMs() > 1000) {
          const [cl1, cl2] = stepMarker(operationId, `cl${i}`);
          const cleanLine = `rm -f -- ${qTmpB64}; printf '__VTB_RC_%d_%s%s__\\n' "$?" '${cl1}' '${cl2}'`;
          await sendObserved(cleanLine, `${cl1}${cl2}__`, `cl${i}`, { capMs: 2000 }).catch(() => {});
        }
        return {
          ok: false,
          code: 'CHUNK_WRITE_FAILED',
          message: `Failed writing chunk ${i} (exit code ${rc ?? 'unknown'}).`,
          interruptedAtChunk: i,
          ...meta,
        };
      }
    }

    // Step 5: Remote decode + SHA-256 + optional syntax check + optional chmod + atomic mv + cleanup.
    const [f1, f2] = stepMarker(operationId, 'fin');
    const fTag = f1 + f2;
    const finalizeLine = buildFinalizeCommand({
      tmpB64, tmpDec, remotePath, sha256, verifySyntax, mode, s1: f1, s2: f2,
    });
    const finalRes = await sendObserved(finalizeLine, `${fTag}__`, 'fin');
    if (finalRes.reason !== 'matched') {
      return { ok: false, ...reasonToError(finalRes.reason, 'finalize'), ...meta };
    }

    const lines = finalRes.snapshot?.lines || [];
    const joined = lines.join('');
    const revision = finalRes.snapshot?.revision;

    if (joined.includes(`__VTB_F_OK_${fTag}__`)) {
      return {
        ok: true,
        remotePath,
        bytes,
        sha256,
        syntaxCheck: verifySyntax === 'none' ? 'skipped' : 'passed',
        revision,
        chunks,
      };
    }

    if (joined.includes(`__VTB_F_DEC_${fTag}__`)) {
      return {
        ok: false,
        code: 'DECODE_FAILED',
        message: 'Remote base64 decode failed; target file was not modified.',
        revision,
        ...meta,
      };
    }

    if (joined.includes(`__VTB_F_SHA_${fTag}__`)) {
      const hashMatch = joined.match(/__VTB_H_([a-fA-F0-9]{0,128})__/);
      const remoteSha256 = hashMatch?.[1] || undefined;
      return {
        ok: false,
        code: 'HASH_MISMATCH',
        message: 'Remote SHA-256 verification failed; target file was not modified.',
        ...(remoteSha256 ? { remoteSha256 } : {}),
        revision,
        ...meta,
      };
    }

    if (joined.includes(`__VTB_F_SYN_${fTag}__`)) {
      const errorOutput = sanitizeErrorSnippet(lines, {
        startMarker: `__VTB_SYN_B_${f1}__`,
        endMarker: `__VTB_F_SYN_${fTag}__`,
        tmpB64,
        tmpDec,
        remotePath,
        normalizedContent,
        chunkList,
      });
      return {
        ok: false,
        code: 'SYNTAX_ERROR',
        message: `Syntax verification (${verifySyntax}) failed; target file was not modified.`,
        syntaxCheck: 'failed',
        ...(errorOutput ? { errorOutput } : {}),
        revision,
        ...meta,
      };
    }

    if (joined.includes(`__VTB_F_MOD_${fTag}__`)) {
      return {
        ok: false,
        code: 'CHMOD_FAILED',
        message: `Remote chmod ${mode} failed; target file was not modified.`,
        revision,
        ...meta,
      };
    }

    if (joined.includes(`__VTB_F_MV_${fTag}__`)) {
      return {
        ok: false,
        code: 'MOVE_FAILED',
        message: 'Remote atomic move failed; target file was not modified.',
        revision,
        ...meta,
      };
    }

    return {
      ok: false,
      code: 'FINALIZE_FAILED',
      message: 'Remote finalization did not produce a recognized status marker; inspect target state.',
      revision,
      ...meta,
    };
  } catch (error) {
    return {
      ok: false,
      code: error.code || 'BRIDGE_ERROR',
      message: error.name === 'BridgeError' ? error.message : 'Terminal put_text request failed.',
      ...meta,
    };
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (ownedClient) client?.close();
  }
}
