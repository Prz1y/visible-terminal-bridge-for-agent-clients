#!/usr/bin/env node
// Standalone wall-clock RPC latency benchmark comparing ephemeral vs pooled
// MCP stdio connections against an isolated temporary broker and PTY session.
// Usage: node scripts/bench-mcp.js [--iterations=20]
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cliPath, cwd, isolated } from '../test/wire.js';

function parseIterations(argv) {
  const flag = argv.find(arg => arg.startsWith('--iterations='));
  if (!flag) return 20;
  const n = Number(flag.slice('--iterations='.length));
  assert.ok(Number.isInteger(n) && n >= 1 && n <= 500, 'Expected --iterations between 1 and 500');
  return n;
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = samples.reduce((acc, v) => acc + v, 0);
  const pick = p => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
  const round = v => Number(v.toFixed(2));
  return {
    count: samples.length,
    minMs: round(sorted[0]),
    p50Ms: round(pick(0.5)),
    meanMs: round(sum / samples.length),
    p95Ms: round(pick(0.95)),
    maxMs: round(sorted[sorted.length - 1]),
    totalMs: round(sum),
  };
}

async function openMcp(env, { pooled, label }) {
  const client = new Client({ name: `bench-${label}`, version: '1' });
  const mcpEnv = pooled ? env : { ...env, VTB_MCP_NO_POOL: '1' };
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, 'mcp', '--compact', '--allow-write', '--agent', `bench-${label}`],
    cwd,
    env: mcpEnv,
  }));
  async function call(name, args = {}) {
    const start = performance.now();
    const response = await client.callTool({ name, arguments: args });
    const elapsed = performance.now() - start;
    assert.equal(Boolean(response.isError), false, `${name} failed: ${response.content?.[0]?.text}`);
    return { elapsed, payload: JSON.parse(response.content[0].text) };
  }
  return { client, call };
}

async function measure(mcp, name, args, iterations) {
  // One warmup call (establishes the pooled socket and delta capability cache).
  const warmup = await mcp.call(name, args);
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const { elapsed } = await mcp.call(name, args);
    samples.push(elapsed);
  }
  return { warmupMs: Number(warmup.elapsed.toFixed(2)), ...stats(samples) };
}

const iterations = parseIterations(process.argv.slice(2));

await isolated(async ({ cli, env }) => {
  const session = (await cli('new', '--name', 'bench', '--program', process.execPath, '--', 'test/tui-fixture.js')).id;
  assert.ok((await cli('wait', session, '--text', 'BRIDGE_TUI_READY')).matched);
  const base = await cli('read', session);

  const ephemeral = await openMcp(env, { pooled: false, label: 'ephemeral' });
  const pooled = await openMcp(env, { pooled: true, label: 'pooled' });
  try {
    const results = {
      platform: process.platform,
      node: process.version,
      iterations,
      terminal_list: {
        ephemeral: await measure(ephemeral, 'terminal_list', { status: 'active' }, iterations),
        pooled: await measure(pooled, 'terminal_list', { status: 'active' }, iterations),
      },
      terminal_snapshot: {
        ephemeral: await measure(ephemeral, 'terminal_snapshot', { session, since: base.revision }, iterations),
        pooled: await measure(pooled, 'terminal_snapshot', { session, since: base.revision }, iterations),
      },
    };

    const ratio = (before, after) => Number((before / Math.max(after, 0.01)).toFixed(1));
    results.speedup = {
      terminal_list: {
        p50x: ratio(results.terminal_list.ephemeral.p50Ms, results.terminal_list.pooled.p50Ms),
        meanx: ratio(results.terminal_list.ephemeral.meanMs, results.terminal_list.pooled.meanMs),
      },
      terminal_snapshot: {
        p50x: ratio(results.terminal_snapshot.ephemeral.p50Ms, results.terminal_snapshot.pooled.p50Ms),
        meanx: ratio(results.terminal_snapshot.ephemeral.meanMs, results.terminal_snapshot.pooled.meanMs),
      },
    };

    console.log(`MCP RPC Latency Benchmark (${results.platform}, Node ${results.node}, N=${iterations} sequential calls)`);
    for (const tool of ['terminal_list', 'terminal_snapshot']) {
      const e = results[tool].ephemeral;
      const p = results[tool].pooled;
      const s = results.speedup[tool];
      console.log(
        `  ${tool}: ephemeral p50=${e.p50Ms}ms mean=${e.meanMs}ms (warmup ${e.warmupMs}ms)` +
        ` -> pooled p50=${p.p50Ms}ms mean=${p.meanMs}ms (warmup ${p.warmupMs}ms)` +
        ` | speedup p50=${s.p50x}x mean=${s.meanx}x`,
      );
    }
    console.log(JSON.stringify(results));
  } finally {
    await Promise.all([ephemeral.client.close(), pooled.client.close()]);
  }
});
