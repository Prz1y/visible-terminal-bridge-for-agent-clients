import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';
import { BridgeError } from './errors.js';
import { implementation } from './ipc.js';
import { autoAttachEnv, createBridgePool } from './adapter.js';
import { acquireFields, contract, createFields, inputFields, uuid } from './protocol.js';

// Keep the UUID validator and JSON Schema format. Repeating its full regex
// in every tool definition is expensive for clients that preload tools.
const shortId = uuid.meta({ pattern: undefined });
function conciseSchema(field) {
  if (field === uuid) return shortId;
  if (field instanceof z.ZodOptional) {
    const inner = field.unwrap();
    if (inner === uuid) return shortId.optional();
    if (inner instanceof z.ZodRecord && inner.valueType === uuid) return z.record(inner.keyType, shortId).optional();
    if (inner instanceof z.ZodObject) {
      const shape = Object.fromEntries(Object.entries(inner.shape).map(([key, value]) => [key, conciseSchema(value)]));
      return z.strictObject(shape).optional();
    }
  }
  return field;
}

export function resolveDefaultCwd(flagValue, env = process.env) {
  const fromFlag = flagValue !== undefined;
  const raw = fromFlag ? flagValue : env.VTB_DEFAULT_CWD;
  if (raw === undefined || (!fromFlag && raw === '')) return undefined;
  const trimmed = raw.trim();
  const source = fromFlag ? '--default-cwd' : 'VTB_DEFAULT_CWD';
  if (!trimmed) throw new BridgeError('INVALID_ARGUMENTS', 'Specify a directory for ' + source + '.');
  if (env.VTB_SSH_HOST !== undefined) {
    // The local environment can point at an unrelated directory on the client.
    return fromFlag ? trimmed : undefined;
  }
  if (!path.isAbsolute(trimmed)) throw new BridgeError('INVALID_ARGUMENTS', 'Use an absolute directory for ' + source + '.');
  // On Windows a rooted path can still omit the drive. Pin it to the
  // adapter's drive because the broker's working directory is independent.
  const resolved = path.resolve(trimmed);
  let stats;
  try {
    stats = statSync(resolved);
  } catch {
    throw new BridgeError('INVALID_ARGUMENTS', `Default working directory does not exist: ${resolved}`);
  }
  if (!stats.isDirectory()) {
    throw new BridgeError('INVALID_ARGUMENTS', `Default working directory is not a directory: ${resolved}`);
  }
  return resolved;
}

export async function runMcp(args = []) {
  const { values } = parseArgs({ args, options: {
    'allow-write': { type: 'boolean', default: false }, agent: { type: 'string' },
    compact: { type: 'boolean', default: false }, 'auto-attach': { type: 'boolean' }, 'default-cwd': { type: 'string' },
  } });
  const defaultCwd = values['allow-write'] ? resolveDefaultCwd(values['default-cwd']) : undefined;
  const defaultAttach = values['allow-write'] && (values['auto-attach'] ?? autoAttachEnv());
  const agent = values.agent || `mcp-${randomUUID().slice(0, 8)}`;
  const role = values['allow-write'] ? 'agent' : 'observer';
  const server = new McpServer(implementation, {
    instructions: 'Start with terminal_info and active sessions. Check the host and handoff screen. Prefer text deltas. A submission or quiet screen cannot prove completion. Stop writing on takeover.' +
      (values.compact ? ' Use compact:false for original JSON.' : ''),
  });
  const pool = createBridgePool({ role });
  const adjustable = new Set(['terminal_list', 'terminal_snapshot', 'terminal_wait', 'terminal_events',
    'terminal_logs', 'terminal_replay', 'terminal_create', 'terminal_acquire', 'terminal_input', 'terminal_close']);
  function register(name, config, handler) {
    if (values.compact) {
      const schema = { ...config.inputSchema };
      for (const key of Object.keys(schema)) schema[key] = conciseSchema(schema[key]);
      if (adjustable.has(name)) schema.compact = z.boolean().optional();
      config.inputSchema = schema;
    }
    server.registerTool(name, config, handler);
  }

  // Both CLI and MCP use the same broker. Disconnecting this adapter leaves
  // the PTY and its lease state intact, so the human can always take over.
  async function call(method, { compact = values.compact, ...params }, extra, options = {}) {
    try {
      const result = await pool.invoke(method, params, { compact, exact: method === 'close', signal: extra.signal, ...options });
      if (method === 'info') result.writeEnabled = values['allow-write'];
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({
        code: error.code || 'BRIDGE_ERROR', message: error.name === 'BridgeError' ? error.message : 'Terminal request failed.',
        ...(method === 'input' && params.operationId ? { operationId: params.operationId } : {}),
      }) }] };
    }
  }

  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const session = z.string().min(1).describe(values.compact ? 'Session UUID or name' :
    'Session ID or name returned by terminal_list or terminal_create');
  const named = method => {
    const { preferDelta, autoTakeover, ...shape } = contract[method].params.shape;
    return { ...shape, session };
  };
  register('terminal_info', {
    description: 'Discover runtime and broker instance IDs, health, version, Node/CLI paths, capabilities and MCP write mode.',
    inputSchema: {}, annotations: readOnly,
  }, (params, extra) => call('info', params, extra));
  register('terminal_list', {
    description: 'Prefer active sessions. Check owner and views. Optional creationContext gives public labels from creation only.',
    inputSchema: contract.list.params.omit({ details: true }).shape, annotations: readOnly,
  }, (params, extra) => call('list', params, extra));
  register('terminal_snapshot', {
    description: 'Read text first. Use since with the last snapshot revision for changed rows. Request structured only for layout.',
    inputSchema: named('snapshot'),
    annotations: readOnly,
  }, (params, extra) => call('snapshot', params, extra));
  register('terminal_output', {
    description: 'Page untrusted PTY output by byte offset on an exact UUID. Requires captureOutput. Use next as after, check gap. Limit 0 for metadata.',
    inputSchema: contract.output.params.shape, annotations: readOnly,
  }, (params, extra) => call('output', params, extra, { exact: true }));
  register('terminal_wait', {
    description: 'Wait for visible text. Use afterRevision for a new occurrence. Echo is not command success.',
    inputSchema: named('wait'), annotations: readOnly,
  }, (params, extra) => call('wait', params, extra, { timeoutMs: (params.timeoutMs ?? 10000) + 3000 }));
  register('terminal_events', {
    description: 'Get a structured snapshot. With since, wait for one screen or control change. Supply the last control generation to detect handoff.',
    inputSchema: { ...named('subscribe'), generation: z.int().nonnegative().optional(), timeoutMs: contract.wait.params.shape.timeoutMs },
    annotations: readOnly,
  }, (params, extra) => call('events', params, extra));
  register('terminal_operation_status', {
    description: 'Query your previously submitted operation UUID on the exact session. Unknown outcome requires inspection.',
    inputSchema: contract['operation-status'].params.shape, annotations: readOnly,
  }, (params, extra) => call('operation-status', params, extra));
  register('terminal_secret_status', {
    description: 'Check the state of an authorized one-use reference. Never provide a secret value.',
    inputSchema: contract['secret-status'].params.shape, annotations: readOnly,
  }, (params, extra) => call('secret-status', params, extra));
  for (const recording of [false, true]) {
    register(recording ? 'terminal_replay' : 'terminal_logs', {
      description: recording ? 'Read one authorized recording page for offline replay. No terminal input.' :
        'Read an authorized page of audit metadata. Use next as the following after cursor. Inspect gap.',
      inputSchema: contract.logs.params.omit({ recording: true, details: true }).shape, annotations: readOnly,
    }, (params, extra) => call('logs', { ...params, recording }, extra));
  }

  // An operator must explicitly configure a write-capable MCP integration.
  // Client permissions and per-session human priority still apply.
  if (values['allow-write']) {
    const { attachOptions, ...createShape } = createFields;
    const { autoTakeover: _omitAutoTakeover, ...attachShape } = attachOptions.unwrap().shape;
    register('terminal_create', {
      description: 'Create a PTY. Save an operationId with conversationId. Use attach:true for a window and check view or attachError. creationContext labels are public. captureOutput buffers 16 MiB. envRefs takes local secret references only.',
      inputSchema: { ...createShape, attachOptions: z.strictObject(attachShape).optional() },
    }, (params, extra) => {
      const { attach: requested, ...rest } = params;
      const attach = requested ?? defaultAttach;
      return call('create', { ...rest, ...(attach && { attach: true }),
        cwd: params.cwd || defaultCwd || (process.env.VTB_SSH_HOST !== undefined ? undefined : process.cwd()) },
      extra, { autoStart: true });
    });
    register('terminal_attach', {
      description: 'Open a Windows Terminal view. Check state=attached. Reuses the current launch unless given a distinct requestId.',
      inputSchema: named('open'),
    }, (params, extra) => call('open', params, extra));
    register('terminal_focus', {
      description: 'Request foreground focus for one attached view. Check focused and reason for OS refusal or unsupported selection.',
      inputSchema: contract.focus.params.shape,
    }, (params, extra) => call('focus', params, extra));
    register('terminal_close_view', {
      description: 'Detach one authorized view. A human-controlled view must be handed off first. The PTY remains live.',
      inputSchema: contract['close-view'].params.shape,
    }, (params, extra) => call('close-view', params, extra));
    register('terminal_acquire', {
      description: 'Acquire once when available. Use includeSnapshot=true and inspect the screen before writing. Use one conversationId UUID per chat on reads, writes, status, renewal, release and close.',
      inputSchema: { session, ...acquireFields },
    }, (params, extra) => call('acquire', { ...params, agent }, extra));
    register('terminal_renew', {
      description: 'Renew the current unexpired lease for its generation. On rejection stop writing and read control state.',
      inputSchema: named('renew'),
    }, (params, extra) => call('renew', params, extra));
    register('terminal_input', {
      description: 'Use lease and fresh operationId. With exact session UUID, generation and inspected expectRevision, a line can use capture (split logs) or replies (opt-in exact prompts). For rapid redraw Ctrl+C, keep the lease and generation and omit expectRevision.',
      inputSchema: {
        ...inputFields, session,
        capture: z.enum(['bash', 'ssh-bash', 'powershell', 'cmd']).optional(),
        replies: z.array(z.strictObject({
          prompt: z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f-\x9f]+$/u),
          answer: z.string().max(256).regex(/^[^\x00-\x1f\x7f-\x9f]*$/u),
        })).min(1).max(16).optional(),
      },
    }, (params, extra) => call('input', params, extra, { timeoutMs: params.observe ? (params.observe.timeoutMs ?? 10000) + 3000 : undefined }));
    register('terminal_release', {
      description: 'Release the agent input lease without closing or interrupting the terminal session.',
      inputSchema: named('release'),
    }, (params, extra) => call('release', params, extra));
    register('terminal_close', {
      description: 'Close only with user authorization, exact UUID, confirm=true and current lease. Check pending and status. The PTY exit code may reflect shutdown.',
      inputSchema: contract.close.params.omit({ agent: true }).shape,
      annotations: { destructiveHint: true, idempotentHint: true },
    }, (params, extra) => call('close', { ...params, agent }, extra));
    register('terminal_forget', {
      description: 'Discard one exited or lost session and its last screen after preserving evidence. Active sessions are refused.',
      inputSchema: contract.forget.params.shape, annotations: { destructiveHint: true },
    }, (params, extra) => call('forget', params, extra));
  }

  // An EOF from the MCP host used to let short-lived RPC connections drain
  // naturally. Close the pool explicitly so idle IPC/SSH clients cannot keep
  // this process alive and cancelled calls cannot leave subscriptions behind.
  const transport = new StdioServerTransport();
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    process.stdin.off('end', shutdown);
    process.stdin.off('close', shutdown);
    process.stdin.off('error', shutdown);
    process.stdout.off('error', shutdown);
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    pool.close();
  }
  function shutdown() {
    if (disposed) return;
    dispose();
    void server.close().catch(() => {});
  }
  transport.onclose = dispose;
  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
  process.stdin.once('error', shutdown);
  process.stdout.once('error', shutdown);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    await server.connect(transport);
  } catch (error) {
    dispose();
    throw error;
  }
}
