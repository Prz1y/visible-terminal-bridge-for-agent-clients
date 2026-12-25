const SHELLS = new Set(['bash', 'sh', 'zsh', 'fish', 'dash', 'ksh', 'cmd', 'powershell', 'pwsh']);
const SSH_VALUE_OPTS = new Set([
  'B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'p', 'Q', 'R', 'S', 'W', 'w',
]);
const SCP_VALUE_OPTS = new Set(['c', 'D', 'F', 'i', 'J', 'l', 'o', 'P', 'S']);
const SFTP_VALUE_OPTS = new Set(['B', 'b', 'c', 'D', 'F', 'i', 'J', 'l', 'o', 'P', 'R', 'S', 's']);

const USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:(?:[\\/]|$)/;
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

function classifyCommandKind(program) {
  if (typeof program !== 'string' || !program) return 'other';
  const base = program.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
  if (base === 'ssh' || base === 'scp' || base === 'sftp') return base;
  if (SHELLS.has(base)) return 'shell';
  return 'other';
}

function truncateUtf16(text, max) {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return text.slice(0, end).trimEnd();
}

export function sanitizeTarget(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) return null;
  if (/[^\x21-\x7e]|[:/\\]/.test(value)) return null;
  const at = value.indexOf('@');
  if (at === -1) return HOST_RE.test(value) ? value : null;
  if (value.indexOf('@', at + 1) !== -1) return null;
  const user = value.slice(0, at);
  const host = value.slice(at + 1);
  return USER_RE.test(user) && HOST_RE.test(host) ? value : null;
}

export function sanitizeRemoteTask(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const bounded = truncateUtf16(cleaned, 128);
  return bounded || null;
}

function parseUriTarget(value, scheme) {
  const prefix = scheme + '://';
  if (value.length <= prefix.length || !value.slice(0, prefix.length).toLowerCase().startsWith(prefix)) return null;
  const authority = value.slice(prefix.length).split(/[/?#]/, 1)[0];
  if (!authority) return null;
  const at = authority.lastIndexOf('@');
  let user = null;
  let hostport = authority;
  if (at !== -1) {
    const userinfo = authority.slice(0, at);
    hostport = authority.slice(at + 1);
    user = userinfo.split(':', 1)[0];
    if (!user) return null;
  }
  if (!hostport || hostport.startsWith('[')) return null;
  let host = hostport;
  const colon = hostport.indexOf(':');
  if (colon !== -1) {
    host = hostport.slice(0, colon);
    const port = hostport.slice(colon + 1);
    if (!/^\d+$/.test(port)) return null;
  }
  return sanitizeTarget(user ? `${user}@${host}` : host);
}

function extractOptionsAndOperands(args, valueOpts, { trackLogin = false, stopAtFirstOperand = false } = {}) {
  const operands = [];
  let loginUser = null;
  let endOfOptions = false;
  if (!Array.isArray(args)) return { operands, loginUser };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (typeof token !== 'string') continue;
    if (!endOfOptions) {
      if (token === '--') {
        endOfOptions = true;
        continue;
      }
      if (token.startsWith('--') && token.length > 2) {
        continue;
      }
      if (token.startsWith('-') && token.length > 1) {
        for (let j = 1; j < token.length; j++) {
          const flag = token[j];
          if (valueOpts.has(flag)) {
            let optValue;
            if (j + 1 < token.length) {
              optValue = token.slice(j + 1);
            } else if (i + 1 < args.length) {
              optValue = args[++i];
            }
            if (trackLogin && flag === 'l' && typeof optValue === 'string') {
              loginUser = optValue;
            }
            break;
          }
        }
        continue;
      }
    }
    operands.push(token);
    if (stopAtFirstOperand) break;
  }
  return { operands, loginUser };
}

function parseRemoteSpec(operand, scheme, { allowBareHost = false } = {}) {
  if (typeof operand !== 'string' || !operand) return null;
  if (operand.toLowerCase().startsWith(scheme + '://')) {
    return parseUriTarget(operand, scheme);
  }
  if (WINDOWS_DRIVE_RE.test(operand)) return null;
  const colon = operand.indexOf(':');
  if (colon !== -1) {
    const before = operand.slice(0, colon);
    if (!before || /[\\/]/.test(before)) return null;
    return sanitizeTarget(before);
  }
  return allowBareHost ? sanitizeTarget(operand) : null;
}

function parseSshTarget(args) {
  const { operands, loginUser } = extractOptionsAndOperands(args, SSH_VALUE_OPTS, {
    trackLogin: true,
    stopAtFirstOperand: true,
  });
  const dest = operands[0];
  if (!dest) return null;
  const parsed = dest.toLowerCase().startsWith('ssh://')
    ? parseUriTarget(dest, 'ssh')
    : sanitizeTarget(dest);
  if (!parsed) return null;
  if (!parsed.includes('@') && loginUser !== null) {
    return sanitizeTarget(`${loginUser}@${parsed}`);
  }
  return parsed;
}

function parseScpTarget(args) {
  const { operands } = extractOptionsAndOperands(args, SCP_VALUE_OPTS);
  for (const operand of operands) {
    const parsed = parseRemoteSpec(operand, 'scp', { allowBareHost: false });
    if (parsed) return parsed;
  }
  return null;
}

function parseSftpTarget(args) {
  const { operands } = extractOptionsAndOperands(args, SFTP_VALUE_OPTS, { stopAtFirstOperand: true });
  return operands[0] ? parseRemoteSpec(operands[0], 'sftp', { allowBareHost: true }) : null;
}

export function deriveSessionContext({ program, args = [], target, remoteTask } = {}) {
  const commandKind = classifyCommandKind(program);
  const declaredTarget = sanitizeTarget(target);
  let finalTarget = null;
  let targetSource = 'unknown';

  if (declaredTarget) {
    finalTarget = declaredTarget;
    targetSource = 'declared';
  } else if (commandKind === 'ssh' || commandKind === 'scp' || commandKind === 'sftp') {
    const parsed = commandKind === 'ssh'
      ? parseSshTarget(args)
      : commandKind === 'scp'
        ? parseScpTarget(args)
        : parseSftpTarget(args);
    if (parsed) {
      finalTarget = parsed;
      targetSource = 'parsed';
    }
  }

  const declaredTask = sanitizeRemoteTask(remoteTask);
  return {
    commandKind,
    target: finalTarget,
    targetSource,
    remoteTask: declaredTask,
    taskSource: declaredTask ? 'declared' : 'unknown',
  };
}
