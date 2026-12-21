import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';
import { connectBridge } from './ipc.js';

export async function runMcp(args = []) {
  const { values } = parseArgs({ args, options: {
    'allow-write': { type: 'boolean', default: false }, agent: { type: 'string' },
  } });
  const agent = values.agent || `mcp-${randomUUID().slice(0, 8)}`;
  const server = new McpServer({ name: 'visible-terminal-bridge', version: '0.1.0-dev.0' });

  // Both CLI and MCP use the same broker. Disconnecting this adapter leaves
  // the PTY and its lease state intact, so the human can always take over.
  async function call(method, params = {}, options = {}) {
    let client;
    try {
      client = await connectBridge({ role: 'agent', autoStart: options.autoStart ?? false });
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
  server.registerTool('terminal_list', {
    description: 'List current shared terminal sessions and their input owners.', inputSchema: {}, annotations: readOnly,
  }, () => call('list'));
  server.registerTool('terminal_snapshot', {
    description: 'Read the actual rendered terminal screen and cursor. Supply a previous revision for changed rows.',
    inputSchema: { session, since: z.number().int().nonnegative().optional(), history: z.number().int().min(0).max(1000).optional() },
    annotations: readOnly,
  }, params => call('snapshot', params));
  server.registerTool('terminal_wait', {
    description: 'Wait for literal text on the active terminal screen without sending input.',
    inputSchema: { session, text: z.string().min(1), timeoutMs: z.number().int().min(1).max(300000).optional(),
      afterRevision: z.number().int().nonnegative().optional() }, annotations: readOnly,
  }, params => call('wait', params, { timeoutMs: (params.timeoutMs ?? 10000) + 3000 }));

  // An operator must explicitly configure a write-capable MCP integration.
  // Client permissions and per-session human priority still apply.
  if (values['allow-write']) {
    server.registerTool('terminal_create', {
      description: 'Create an authorized local PTY session. The human can attach to this session in a visible terminal.',
      inputSchema: { name: z.string().optional(), program: z.string().optional(), args: z.array(z.string()).optional(),
        cwd: z.string().optional(), cols: z.number().int().min(2).max(1000).optional(), rows: z.number().int().min(1).max(500).optional() },
    }, params => call('create', { ...params, cwd: params.cwd || process.cwd() }, { autoStart: true }));
    server.registerTool('terminal_acquire', {
      description: 'Obtain an input lease only when the session is available. If a human has control, wait for their explicit handoff.',
      inputSchema: { session },
    }, params => call('acquire', { ...params, agent }));
    server.registerTool('terminal_input', {
      description: 'Send text, a command line with Enter, or named keys under a current input lease. Submission is not command completion. Re-read the screen to verify the result.',
      inputSchema: { session, lease: z.string().min(1), text: z.string().optional(), line: z.string().optional(),
        keys: z.array(z.string()).min(1).optional(), expectRevision: z.number().int().nonnegative().optional() },
    }, params => call('input', params));
    server.registerTool('terminal_release', {
      description: 'Release the agent input lease without closing or interrupting the terminal session.',
      inputSchema: { session, lease: z.string().min(1) },
    }, params => call('release', params));
  }

  await server.connect(new StdioServerTransport());
}
