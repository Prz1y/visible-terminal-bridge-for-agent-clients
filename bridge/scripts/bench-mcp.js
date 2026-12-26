#!/usr/bin/env node
// Measure real MCP stdio RPC and four-tool interaction latency against one
// isolated broker. The optional baseline is the CLI in a separate checkout
// using the same protocol. It does not switch any production adapter option.
// node scripts/bench-mcp.js --baseline-cli=/path/to/base/bridge/src/cli.js
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cliPath, cwd, isolated } from '../test/wire.js';

const { values } = parseArgs({ options: {
  'baseline-cli': { type: 'string' }, iterations: { type: 'string', default: '20' },
  cold: { type: 'string', default: '5' }, batches: { type: 'string', default: '5' },
} });
function count(value) {
  const n = Number(value);
  assert.ok(Number.isSafeInteger(n) && n >= 1 && n <= 500, 'Sample count must be between 1 and 500');
  return n;
}
const iterations = count(values.iterations), cold = count(values.cold), batches = count(values.batches);
const candidates = [{ label: 'current', cli: cliPath }];
if (values['baseline-cli']) {
  const baseline = path.resolve(values['baseline-cli']);
  assert.notEqual(baseline, cliPath, 'Use a different checkout for the baseline CLI');
  candidates.unshift({ label: 'baseline', cli: baseline });
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const round = value => Number(value.toFixed(3));
  const percentile = p => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
  return { count: sorted.length, minMs: round(sorted[0]), p50Ms: round(percentile(0.5)),
    p95Ms: round(percentile(0.95)), maxMs: round(sorted.at(-1)), meanMs: round(samples.reduce((sum, value) => sum + value, 0) / samples.length) };
}

async function openMcp(candidate, env) {
  const start = performance.now();
  const client = new Client({ name: 'vtb-rpc-benchmark', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [candidate.cli, 'mcp', '--compact', '--allow-write', '--agent', 'bench'], cwd, env }));
  const initializationMs = performance.now() - start;
  async function call(method, args = {}) {
    const start = performance.now();
    const response = await client.callTool({ name: 'terminal_' + method, arguments: args });
    const ms = performance.now() - start;
    assert.equal(Boolean(response.isError), false, `${method}: ${response.content?.[0]?.text}`);
    return { ms, result: JSON.parse(response.content[0].text) };
  }
  return { client, initializationMs, call };
}

const fixture = [
  "process.stdin.setRawMode(true); process.stdin.setEncoding('utf8');",
  "let count = 0; const output = text => process.stdout.write(text);",
  "process.stdin.on('data', data => { for (const c of data) {",
  "  if (c === 'a') output('\\r\\x1b[2KPROGRESS_' + ++count);",
  "} });",
  "output('\\x1b[2J\\x1b[H' + Array.from({length:29}, (_,i) =>",
  "  'job=' + i + ' read=4130MiB/s write=3512MiB/s iops=18213 errors=0\\r\\n').join('') + 'READY');",
].join('\n');

await isolated(async ({ cli, env }) => {
  const session = (await cli('new', '--name', 'bench', '--program', process.execPath, '--', '-e', fixture)).id;
  assert.ok((await cli('wait', session, '--text', 'READY')).matched);
  const base = await cli('read', session);
  const listArgs = { status: 'active' };
  const deltaArgs = { session, since: base.revision };
  const work = {};
  for (const { label } of candidates) work[label] = { coldInit: [], coldFirstList: [], coldTotal: [],
    list: [], snapshot: [], delta: [], firstParallelBatch: [], warmParallelBatch: [], workflow: [] };

  // Alternate builds so cold-start and steady-state samples experience the
  // same machine load. Cold means a fresh MCP process against a ready broker.
  for (let i = 0; i < cold; i++) {
    for (const candidate of candidates) {
      const sample = work[candidate.label];
      const mcp = await openMcp(candidate, env);
      try {
        const first = await mcp.call('list', listArgs);
        assert.ok(first.result.some(item => item.id === session));
        sample.coldInit.push(mcp.initializationMs);
        sample.coldFirstList.push(first.ms);
        sample.coldTotal.push(mcp.initializationMs + first.ms);
      } finally { await mcp.client.close(); }
    }
  }

  const clients = [];
  try {
    for (const candidate of candidates) clients.push({ label: candidate.label, ...await openMcp(candidate, env) });
    const operations = [ ['list', 'list', listArgs], ['snapshot', 'snapshot', { session }], ['delta', 'snapshot', deltaArgs] ];
    for (const [metric, method, args] of operations) {
      const warmups = [];
      for (const mcp of clients) warmups.push((await mcp.call(method, args)).result);
      if (warmups.length === 2) assert.deepEqual(warmups[0], warmups[1], `${metric} payload changed`);
      for (let i = 0; i < iterations; i++) {
        for (const mcp of clients) work[mcp.label][metric].push((await mcp.call(method, args)).ms);
      }
    }

    async function parallel(mcp) {
      const start = performance.now();
      const results = await Promise.all(Array.from({ length: 10 }, () => mcp.call('snapshot', deltaArgs)));
      assert.ok(results.every(({ result }) => result.revision === base.revision));
      return performance.now() - start;
    }
    // The first burst includes opening any extra connections. Keep that
    // cost visible alongside subsequent fully warmed parallel batches.
    for (const mcp of clients) work[mcp.label].firstParallelBatch.push(await parallel(mcp));
    for (let i = 0; i < batches; i++) {
      for (const mcp of clients) work[mcp.label].warmParallelBatch.push(await parallel(mcp));
    }

    let seq = 0;
    for (let i = 0; i < batches; i++) {
      for (const mcp of clients) {
        const start = performance.now();
        const { result: acquired } = await mcp.call('acquire', { session, ttlMs: 30000 });
        const { lease, control: { generation } } = acquired;
        try {
          const { result: snapshot } = await mcp.call('snapshot', { session });
          const operationId = randomUUID();
          const { result: input } = await mcp.call('input', { session, lease, generation, operationId,
            expectRevision: snapshot.revision, text: 'a', observe: { text: 'PROGRESS_' + ++seq, timeoutMs: 4000 } });
          assert.equal(input.operationId, operationId);
          assert.equal(input.reason, 'matched');
        } finally { await mcp.call('release', { session, lease }); }
        work[mcp.label].workflow.push(performance.now() - start);
      }
    }
  } finally { await Promise.all(clients.map(mcp => mcp.client.close())); }

  const report = { platform: process.platform, node: process.version, candidates,
    samples: Object.fromEntries(Object.entries(work).map(([label, metrics]) => [label,
      Object.fromEntries(Object.entries(metrics).map(([metric, samples]) => [metric, stats(samples)]))])) };
  if (report.samples.baseline) report.p50Speedup = Object.fromEntries(Object.entries(report.samples.baseline).map(([metric, baseline]) =>
    [metric, Number((baseline.p50Ms / Math.max(0.001, report.samples.current[metric].p50Ms)).toFixed(2))]));
  console.log(JSON.stringify(report, null, 2));
});
