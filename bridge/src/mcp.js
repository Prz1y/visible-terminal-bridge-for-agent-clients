import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';
import { implementation } from './ipc.js';
import { invoke } from './adapter.js';
import { terminalOpen, terminalOpenSchema, terminalRun, terminalRunSchema } from './composite.js';
import { contract, inputFields, uuid } from './protocol.js';

// Keep the UUID validator and JSON Schema format. Repeating its full regex
// in every tool definition is expensive for clients that preload tools.
const shortId = uuid.meta({ pattern: undefined });
function conciseSchema(field) {
  if (field === uuid) return shortId;
  if (field instanceof z.ZodOptional) {
    const inner = field.unwrap();
    if (inner === uuid) return shortId.optional();
    if (inner instanceof z.ZodRecord && inner.valueType === uuid) return z.record(inner.keyType, shortId).optional();
  }
  return field;
}

export async function runMcp(args = []) {
  const { values } = parseArgs({ args, options: {
    'allow-write': { type: 'boolean', default: false }, agent: { type: 'string' },
    compact: { type: 'boolean', default: false },
  } });
  const agent = values.agent || `mcp-${randomUUID().slice(0, 8)}`;
  const role = values['allow-write'] ? 'agent' : 'observer';
  const server = new McpServer(implementation);
  const adjustable = new Set(['terminal_list', 'terminal_snapshot', 'terminal_wait', 'terminal_events',
    'terminal_logs', 'terminal_replay', 'terminal_create', 'terminal_input', 'terminal_close',
    'terminal_open', 'terminal_run']);
  function register(name, config, handler) {
    if (values.compact) {
      const schema = { ...config.inputSchema };
      for (const key of Object.keys(schema)) schema[key] = conciseSchema(schema[key]);
      if (adjustable.has(name)) schema.compact = z.boolean().optional().describe('False for original JSON');
      config.inputSchema = schema;
    }
    server.registerTool(name, config, handler);
  }

  // Both CLI and MCP use the same broker. Disconnecting this adapter leaves
  // the PTY and its lease state intact, so the human can always take over.
  async function call(method, { compact = values.compact, ...params } = {}, options = {}) {
    try {
      const result = await invoke(method, params, { role, compact, exact: method === 'close', ...options });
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
  }, () => call('info'));
  register('terminal_list', {
    description: 'List sessions, owners, views, capture and recovery settings. Prefer active. Defaults to all.',
    inputSchema: contract.list.params.omit({ details: true }).shape, annotations: readOnly,
  }, params => call('list', params));
  register('terminal_snapshot', {
    description: 'Read the actual rendered terminal screen and cursor. Supply a previous revision for changed rows.',
    inputSchema: named('snapshot'),
    annotations: readOnly,
  }, params => call('snapshot', params));
  register('terminal_output', {
    description: 'Page untrusted PTY output by byte offset on an exact UUID. Requires captureOutput. Use next as after, check gap. Limit 0 for metadata.',
    inputSchema: contract.output.params.shape, annotations: readOnly,
  }, params => call('output', params, { exact: true }));
  register('terminal_wait', {
    description: 'Wait for visible text. Use afterRevision for a new occurrence. Echo is not command success.',
    inputSchema: named('wait'), annotations: readOnly,
  }, (params, extra) => call('wait', params, { timeoutMs: (params.timeoutMs ?? 10000) + 3000, signal: extra.signal }));
  register('terminal_events', {
    description: 'Get a structured snapshot. With since, wait for one screen or control change. Supply the last control generation to detect handoff.',
    inputSchema: { ...named('subscribe'), generation: z.int().nonnegative().optional(), timeoutMs: contract.wait.params.shape.timeoutMs },
    annotations: readOnly,
  }, (params, extra) => call('events', params, { signal: extra.signal }));
  register('terminal_operation_status', {
    description: 'Query your previously submitted operation UUID on the exact session. Unknown outcome requires inspection.',
    inputSchema: contract['operation-status'].params.shape, annotations: readOnly,
  }, params => call('operation-status', params));
  register('terminal_secret_status', {
    description: 'Check the state of an authorized one-use reference. Never provide a secret value.',
    inputSchema: contract['secret-status'].params.shape, annotations: readOnly,
  }, params => call('secret-status', params));
  for (const recording of [false, true]) {
    register(recording ? 'terminal_replay' : 'terminal_logs', {
      description: recording ? 'Read one authorized recording page for offline replay. No terminal input.' :
        'Read an authorized page of audit metadata. Use next as the following after cursor. Inspect gap.',
      inputSchema: contract.logs.params.omit({ recording: true, details: true }).shape, annotations: readOnly,
    }, params => call('logs', { ...params, recording }));
  }

  // An operator must explicitly configure a write-capable MCP integration.
  // Client permissions and per-session human priority still apply.
  if (values['allow-write']) {
    register('terminal_create', {
      description: 'Create a PTY. Keep the chat conversationId and save an operationId UUID for retries. captureOutput retains 16 MiB of nonsecret logs. Use local secret --stdin references in envRefs, never values.',
      inputSchema: contract.create.params.shape,
    }, params => call('create', { ...params, cwd: params.cwd || (process.env.VTB_SSH_HOST ? undefined : process.cwd()) }, { autoStart: true }));
    register('terminal_attach', {
      description: 'Open a Windows Terminal view. Check state=attached. Reuses the current launch unless given a distinct requestId.',
      inputSchema: named('open'),
    }, params => call('open', params, { timeoutMs: 16000 }));
    register('terminal_focus', {
      description: 'Request foreground focus for one attached view. Check focused and reason for OS refusal or unsupported selection.',
      inputSchema: contract.focus.params.shape,
    }, params => call('focus', params));
    register('terminal_close_view', {
      description: 'Detach one authorized view. A human-controlled view must be handed off first. The PTY remains live.',
      inputSchema: contract['close-view'].params.shape,
    }, params => call('close-view', params));
    register('terminal_acquire', {
      description: 'Acquire once when available. Keep the lease and read before writing. Use one conversationId UUID per chat on reads, writes, status, renewal, release and close.',
      inputSchema: { session, ...contract.acquire.params.omit({ session: true, agent: true }).shape },
    }, params => call('acquire', { ...params, agent }));
    register('terminal_renew', {
      description: 'Renew the current unexpired lease for its generation. On rejection stop writing and read control state.',
      inputSchema: named('renew'),
    }, params => call('renew', params));
    register('terminal_input', {
      description: 'Send one input under a current lease. Save an operationId UUID before submission and use terminal_operation_status on lost replies. Read a fresh screen after handoff. Observe output separately from command success.',
      inputSchema: { ...inputFields, session },
    }, (params, extra) => call('input', params, { signal: extra.signal,
      timeoutMs: params.observe ? (params.observe.timeoutMs ?? 10000) + 3000 : undefined }));
    register('terminal_release', {
      description: 'Release the agent input lease without closing or interrupting the terminal session.',
      inputSchema: named('release'),
    }, params => call('release', params));
    register('terminal_close', {
      description: 'End the exact PTY and its views only with explicit user authorization. Running sessions require confirm=true and your current lease. Check pending/status/exit.',
      inputSchema: contract.close.params.omit({ agent: true }).shape,
      annotations: { destructiveHint: true, idempotentHint: true },
    }, params => call('close', { ...params, agent }));
    register('terminal_forget', {
      description: 'Discard one exited or lost session and its last screen after preserving evidence. Active sessions are refused.',
      inputSchema: contract.forget.params.shape, annotations: { destructiveHint: true },
    }, params => call('forget', params));
    register('terminal_open', {
      description: 'Composite helper: create a PTY, optionally attach a visible view (default true), and optionally acquire a lease with snapshot in one turn. Partial failures never kill the created PTY.',
      inputSchema: terminalOpenSchema,
    }, async ({ compact = values.compact, ...params }, extra) => {
      try {
        const result = await terminalOpen(params, { role, agent, compact, signal: extra.signal });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({
          code: error.code || 'BRIDGE_ERROR', message: error.name === 'BridgeError' ? error.message : 'Terminal request failed.',
        }) }] };
      }
    });
    register('terminal_run', {
      description: 'Composite helper: optionally acquire and inspect a fresh snapshot, refuse alternate-buffer TUIs or password prompts without typing, send one line with bounded observation, and optionally release on clean completion. Never closes sessions.',
      inputSchema: terminalRunSchema(session),
    }, async ({ compact = values.compact, ...params }, extra) => {
      try {
        const result = await terminalRun(params, { role, agent, compact, signal: extra.signal });
        return {
          ...(result.ok === false ? { isError: true } : {}),
          content: [{ type: 'text', text: JSON.stringify(result) }],
        };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({
          code: error.code || 'BRIDGE_ERROR', message: error.name === 'BridgeError' ? error.message : 'Terminal request failed.',
          ...(params.operationId ? { operationId: params.operationId } : {}),
        }) }] };
      }
    });
  }

  await server.connect(new StdioServerTransport());
}
