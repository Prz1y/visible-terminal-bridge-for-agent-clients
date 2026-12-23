import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';
import { connectBridge, discoverBridge, implementation, resolveSession } from './ipc.js';
import { contract, inputFields } from './protocol.js';

export async function runMcp(args = []) {
  const { values } = parseArgs({ args, options: {
    'allow-write': { type: 'boolean', default: false }, agent: { type: 'string' },
  } });
  const agent = values.agent || `mcp-${randomUUID().slice(0, 8)}`;
  const role = values['allow-write'] ? 'agent' : 'observer';
  const server = new McpServer(implementation);

  // Both CLI and MCP use the same broker. Disconnecting this adapter leaves
  // the PTY and its lease state intact, so the human can always take over.
  async function call(method, params = {}, options = {}) {
    let client;
    try {
      if (method === 'info') {
        const info = { ...await discoverBridge(role), writeEnabled: values['allow-write'] };
        return { content: [{ type: 'text', text: JSON.stringify(info) }] };
      }
      client = await connectBridge({ role, autoStart: options.autoStart ?? false });
      if (params.session && !['close', 'forget'].includes(method)) {
        params.session = await resolveSession(client, params.session);
      }
      const result = await client.request(method, params, options.timeoutMs);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({
        code: error.code || 'BRIDGE_ERROR', message: error.message,
      }) }] };
    } finally {
      client?.close();
    }
  }

  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const session = z.string().min(1).describe('Session ID or name returned by terminal_list or terminal_create');
  const named = method => ({ ...contract[method].params.shape, session });
  server.registerTool('terminal_info', {
    description: 'Discover runtime and broker instance IDs, health, version, Node/CLI paths, capabilities and MCP write mode.',
    inputSchema: {}, annotations: readOnly,
  }, () => call('info'));
  server.registerTool('terminal_list', {
    description: 'List shared sessions, owners and views. Prefer active for selection. Defaults to all, including retained exits.',
    inputSchema: contract.list.params.shape, annotations: readOnly,
  }, params => call('list', params));
  server.registerTool('terminal_snapshot', {
    description: 'Read the actual rendered terminal screen and cursor. Supply a previous revision for changed rows.',
    inputSchema: named('snapshot'),
    annotations: readOnly,
  }, params => call('snapshot', params));
  server.registerTool('terminal_wait', {
    description: 'Wait for literal text on the active terminal screen without sending input.',
    inputSchema: named('wait'), annotations: readOnly,
  }, params => call('wait', params, { timeoutMs: (params.timeoutMs ?? 10000) + 3000 }));

  // An operator must explicitly configure a write-capable MCP integration.
  // Client permissions and per-session human priority still apply.
  if (values['allow-write']) {
    server.registerTool('terminal_create', {
      description: 'Create an authorized PTY. For trusted programs use one-use refs from local secret --stdin. Never send secret values in tool arguments.',
      inputSchema: contract.create.params.shape,
    }, params => call('create', { ...params, cwd: params.cwd || (process.env.VTB_SSH_HOST ? undefined : process.cwd()) }, { autoStart: true }));
    server.registerTool('terminal_attach', {
      description: 'Open a Windows Terminal view. Check state=attached. Reuses the current launch unless given a distinct requestId.',
      inputSchema: named('open'),
    }, params => call('open', params, { timeoutMs: 16000 }));
    server.registerTool('terminal_focus', {
      description: 'Request foreground focus for one attached view. Check focused and reason for OS refusal or unsupported selection.',
      inputSchema: contract.focus.params.shape,
    }, params => call('focus', params));
    server.registerTool('terminal_close_view', {
      description: 'Detach only this authorized view. Preserve its underlying session, input owner and other views.',
      inputSchema: contract['close-view'].params.shape,
    }, params => call('close-view', params));
    server.registerTool('terminal_acquire', {
      description: 'Obtain an input lease only when the session is available. If a human has control, wait for their explicit handoff.',
      inputSchema: { session },
    }, params => call('acquire', { ...params, agent }));
    server.registerTool('terminal_input', {
      description: 'Send one of text, line or keys under a lease. Optionally observe change ({}), literal text, quiet after change or exit. Check reason and snapshot. Echo or quiet cannot prove completion. Never resend automatically on timeout.',
      inputSchema: { ...inputFields, session },
    }, params => call('input', params, { timeoutMs: params.observe ? (params.observe.timeoutMs ?? 10000) + 3000 : undefined }));
    server.registerTool('terminal_release', {
      description: 'Release the agent input lease without closing or interrupting the terminal session.',
      inputSchema: named('release'),
    }, params => call('release', params));
    server.registerTool('terminal_close', {
      description: 'End the exact PTY and its views only with explicit user authorization. Running sessions require confirm=true and your current lease. Check pending/status/exit.',
      inputSchema: contract.close.params.omit({ agent: true }).shape,
      annotations: { destructiveHint: true, idempotentHint: true },
    }, params => call('close', { ...params, agent }));
    server.registerTool('terminal_forget', {
      description: 'Discard one exited or lost session and its last screen after preserving evidence. Active sessions are refused.',
      inputSchema: contract.forget.params.shape, annotations: { destructiveHint: true },
    }, params => call('forget', params));
  }

  await server.connect(new StdioServerTransport());
}
