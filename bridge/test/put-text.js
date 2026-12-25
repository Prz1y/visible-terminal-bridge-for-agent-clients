import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BridgeError } from '../src/errors.js';
import { uuid } from '../src/protocol.js';
import {
  MAX_CONTENT_BYTES,
  MAX_LINE_BYTES,
  deriveOperationId,
  putText,
  shellQuote,
} from '../src/put-text.js';
import { cliPath, cwd, isolated } from './wire.js';

function sha256Hex(value) {
  return createHash('sha256').update(Buffer.from(value, 'utf8')).digest('hex');
}

function createMockClient({
  snapshot = {},
  onInput,
} = {}) {
  const calls = [];
  let revision = snapshot.revision ?? 10;
  const baseSnap = {
    id: randomUUID(),
    status: 'running',
    buffer: 'normal',
    private: false,
    modes: {},
    control: { owner: 'agent', generation: 1, private: false },
    lines: ['$ '],
    ...snapshot,
  };
  return {
    calls,
    hello: { capabilities: ['snapshot', 'input', 'input.handoff', 'wait.fresh'] },
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'snapshot') {
        return { ...baseSnap, revision };
      }
      if (method === 'input') {
        revision++;
        if (onInput) return onInput(params, calls, revision, baseSnap);
        const expected = params.observe?.text || '';
        const line = params.line || '';
        if (line.includes('__VTB_PT_')) {
          return { submitted: true, session: params.session, revision, reason: 'matched', snapshot: { ...baseSnap, revision, lines: [expected] } };
        }
        if (line.includes('__VTB_F_OK_')) {
          return { submitted: true, session: params.session, revision, reason: 'matched', snapshot: { ...baseSnap, revision, lines: [`__VTB_F_OK_${expected}`] } };
        }
        return {
          submitted: true,
          session: params.session,
          revision,
          reason: 'matched',
          snapshot: { ...baseSnap, revision, lines: [`__VTB_RC_0_${expected}`] },
        };
      }
      throw new BridgeError('UNKNOWN_METHOD', `Unexpected method ${method}`);
    },
    close() {},
  };
}

function baseParams(overrides = {}) {
  return {
    session: randomUUID(),
    lease: randomUUID(),
    generation: 1,
    remotePath: '/tmp/test-script.sh',
    content: '#!/usr/bin/env bash\necho ok\n',
    ...overrides,
  };
}

test('rejects content over 256 KiB with PAYLOAD_TOO_LARGE and scp/HTTP guidance', async () => {
  const client = createMockClient();
  const canary = 'SECRET_BIG_CANARY_887766';
  const oversized = canary + 'a'.repeat(MAX_CONTENT_BYTES - canary.length + 1);
  const res = await putText(baseParams({ content: oversized }), { client });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'PAYLOAD_TOO_LARGE');
  assert.match(res.message, /scp/i);
  assert.match(res.message, /holdOnExit/i);
  assert.match(res.message, /HTTP/i);
  assert.equal(client.calls.length, 0);
  assert.ok(!JSON.stringify(res).includes(canary));

  // Multi-byte UTF-8: fewer than 262,144 UTF-16 code units, but > 262,144 UTF-8 bytes.
  const multiByte = '中'.repeat(90000); // 270,000 UTF-8 bytes
  assert.ok(multiByte.length < MAX_CONTENT_BYTES);
  const resUtf8 = await putText(baseParams({ content: multiByte }), { client });
  assert.equal(resUtf8.ok, false);
  assert.equal(resUtf8.code, 'PAYLOAD_TOO_LARGE');
  assert.equal(client.calls.length, 0);
});

test('rejects invalid remotePath values without touching broker', async () => {
  const client = createMockClient();
  const invalidPaths = [
    '',
    'relative/path.sh',
    '/',
    '/tmp/dir/',
    '/tmp/has\nnewline.sh',
    '/tmp/has\rcr.sh',
    '/tmp/has\0nul.sh',
    '/tmp/has\x1besc.sh',
    '/tmp/has\ttab.sh',
  ];
  for (const remotePath of invalidPaths) {
    const res = await putText(baseParams({ remotePath }), { client });
    assert.equal(res.ok, false, `Expected failure for ${JSON.stringify(remotePath)}`);
    assert.equal(res.code, 'INVALID_PATH', `Expected INVALID_PATH for ${JSON.stringify(remotePath)}`);
  }
  assert.equal(client.calls.length, 0);
});

test('rejects invalid chmod mode values without touching broker', async () => {
  const client = createMockClient();
  for (const mode of ['999', '77', '07555', '+x', '0755; id', '']) {
    const res = await putText(baseParams({ mode }), { client });
    assert.equal(res.ok, false, `Expected failure for mode=${mode}`);
    assert.equal(res.code, 'INVALID_MODE');
  }
  assert.equal(client.calls.length, 0);
});

test('escapes single quotes, neutralizes leading dash with --, uses portable base64/sha256, and bounds line lengths', async () => {
  const client = createMockClient();
  const remotePath = "/tmp/-dash'dir/-weird's script.sh";
  const opId = randomUUID();
  const res = await putText(baseParams({
    remotePath,
    content: '#!/usr/bin/env bash\r\necho "hello"\r\n',
    mkdirp: true,
    mode: '0755',
    verifySyntax: 'bash',
    operationId: opId,
  }), { client });

  assert.equal(res.ok, true);
  assert.equal(res.syntaxCheck, 'passed');
  assert.equal(res.sha256, sha256Hex('#!/usr/bin/env bash\necho "hello"\n'));

  const inputCalls = client.calls.filter(c => c.method === 'input');
  assert.ok(inputCalls.length >= 4); // preflight, mkdir, trunc, chunk, finalize
  for (const call of inputCalls) {
    assert.ok(Buffer.byteLength(call.params.line, 'utf8') < MAX_LINE_BYTES);
    assert.ok(uuid.safeParse(call.params.operationId).success, 'Per-step operationId must satisfy broker z.uuid()');
  }

  const mkdirLine = inputCalls.find(c => c.params.line.startsWith('mkdir -p -- '))?.params.line;
  assert.ok(mkdirLine, 'Expected mkdir -p -- command');
  assert.ok(mkdirLine.includes(shellQuote("/tmp/-dash'dir")));

  const finalizeLine = inputCalls.at(-1).params.line;
  assert.ok(finalizeLine.includes(shellQuote(remotePath)));
  assert.ok(finalizeLine.includes('base64 -d') && finalizeLine.includes('base64 -D'));
  assert.ok(finalizeLine.includes('sha256sum') && finalizeLine.includes('shasum -a 256'));
  assert.ok(finalizeLine.includes('bash -n -- "$_d"'));
  assert.ok(finalizeLine.includes('chmod 0755 -- "$_d"'));
  assert.ok(finalizeLine.includes('mv -f -- "$_d" "$_t"'));
  assert.ok(finalizeLine.includes('rm -f -- "$_b" "$_d"'));

  // Deterministic operationId derivation across calls.
  assert.equal(deriveOperationId(opId, 'c0'), deriveOperationId(opId, 'c0'));
  assert.notEqual(deriveOperationId(opId, 'c0'), deriveOperationId(opId, 'c1'));

  // When operationId is omitted, internal input RPCs omit operationId.
  const noOpClient = createMockClient();
  const resNoOp = await putText(baseParams({ content: 'hello\n' }), { client: noOpClient });
  assert.equal(resNoOp.ok, true);
  for (const call of noOpClient.calls.filter(c => c.method === 'input')) {
    assert.equal(call.params.operationId, undefined);
  }
});

test('rejects alternate buffer (buffer=alternate or modes.alternate=true) before sending any input', async () => {
  for (const snapshot of [{ buffer: 'alternate' }, { buffer: 'normal', modes: { alternate: true } }]) {
    const client = createMockClient({ snapshot });
    const res = await putText(baseParams(), { client });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ALTERNATE_BUFFER');
    assert.equal(client.calls.filter(c => c.method === 'input').length, 0);
  }
});

test('aborts cleanly on preflight non-POSIX shell timeout without creating temp files', async () => {
  const client = createMockClient({
    onInput(params, calls, revision, baseSnap) {
      return {
        submitted: true,
        session: params.session,
        revision,
        reason: 'timeout',
        snapshot: { ...baseSnap, revision, lines: ['>>> SyntaxError: invalid syntax'] },
      };
    },
  });
  const res = await putText(baseParams(), { client });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'SHELL_NOT_READY');
  const inputCalls = client.calls.filter(c => c.method === 'input');
  assert.equal(inputCalls.length, 1);
  assert.ok(inputCalls[0].params.line.includes('__VTB_PT_'));
});

test('immediate interruption invariant: stops on mid-chunk error with interruptedAtChunk and zero extra inputs', async () => {
  for (const errCode of ['LEASE_REVOKED', 'HUMAN_CONTROLLED', 'STATE_UNKNOWN', 'SCREEN_CHANGED', 'SESSION_EXITED']) {
    let chunkInputsSeen = 0;
    const canary = 'SECRET_MID_CHUNK_CANARY_112233';
    const content = `# ${canary}\n` + 'echo line_payload_data_0123456789\n'.repeat(120); // ~4 KB -> multiple chunks
    const client = createMockClient({
      onInput(params, calls, revision, baseSnap) {
        const line = params.line;
        const expected = params.observe.text;
        if (line.includes('__VTB_PT_')) {
          return { submitted: true, session: params.session, revision, reason: 'matched', snapshot: { ...baseSnap, revision, lines: [expected] } };
        }
        if (line.startsWith(': > ')) {
          return { submitted: true, session: params.session, revision, reason: 'matched', snapshot: { ...baseSnap, revision, lines: [`__VTB_RC_0_${expected}`] } };
        }
        if (line.startsWith("printf '%s' '")) {
          const idx = chunkInputsSeen++;
          if (idx === 2) throw new BridgeError(errCode, `Simulated ${errCode} at chunk 2`);
          return { submitted: true, session: params.session, revision, reason: 'matched', snapshot: { ...baseSnap, revision, lines: [`__VTB_RC_0_${expected}`] } };
        }
        assert.fail(`Unexpected input after interruption: ${line}`);
      },
    });

    const res = await putText(baseParams({ content, chunkBytes: 512 }), { client });
    assert.equal(res.ok, false);
    assert.equal(res.code, errCode);
    assert.equal(res.interruptedAtChunk, 2);
    assert.ok(res.chunks > 3);
    assert.equal(res.remotePath, '/tmp/test-script.sh');
    assert.equal(res.bytes, Buffer.byteLength(content, 'utf8'));
    assert.equal(res.sha256, sha256Hex(content));
    assert.equal(chunkInputsSeen, 3); // chunks 0, 1 succeeded, chunk 2 threw -> stopped!
    const inputCalls = client.calls.filter(c => c.method === 'input');
    // Only preflight + trunc + chunks 0,1,2 = 5 inputs; ZERO cleanup or finalize calls.
    assert.equal(inputCalls.length, 5);
    assert.ok(!JSON.stringify(res).includes(canary));
    assert.ok(!JSON.stringify(res).includes(Buffer.from(canary).toString('base64').slice(0, 20)));
  }
});

test('syntax failure returns syntaxCheck=failed and redacts content lines without leaking secrets', async () => {
  const canary = 'TOP_SECRET_API_TOKEN_DO_NOT_LEAK_42';
  const content = `#!/usr/bin/env python3\nTOKEN = "${canary}" (\n`;
  const client = createMockClient({
    onInput(params, calls, revision, baseSnap) {
      const line = params.line;
      const expected = params.observe.text;
      if (line.includes('__VTB_PT_')) {
        return { submitted: true, session: params.session, revision, reason: 'matched', snapshot: { ...baseSnap, revision, lines: [expected] } };
      }
      if (line.includes('__VTB_F_OK_')) {
        const s1 = expected.slice(0, 6);
        return {
          submitted: true,
          session: params.session,
          revision,
          reason: 'matched',
          snapshot: {
            ...baseSnap,
            revision,
            lines: [
              `__VTB_SYN_B_${s1}__`,
              '  File "/tmp/test-script.sh.vtb-dec.12345678", line 2',
              `    TOKEN = "${canary}" (`,
              'SyntaxError: was never closed',
              `__VTB_F_SYN_${expected}`,
            ],
          },
        };
      }
      return { submitted: true, session: params.session, revision, reason: 'matched', snapshot: { ...baseSnap, revision, lines: [`__VTB_RC_0_${expected}`] } };
    },
  });

  const res = await putText(baseParams({ content, verifySyntax: 'python3' }), { client });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'SYNTAX_ERROR');
  assert.equal(res.syntaxCheck, 'failed');
  assert.match(res.errorOutput, /SyntaxError: was never closed/);
  assert.ok(!JSON.stringify(res).includes(canary), 'Secret line leaked into error output');
  assert.ok(!JSON.stringify(res).includes(Buffer.from(canary).toString('base64').slice(0, 16)));
});

test('supports empty content and eol=preserve vs default eol=lf', async () => {
  const emptyClient = createMockClient();
  const emptyRes = await putText(baseParams({ content: '' }), { client: emptyClient });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.bytes, 0);
  assert.equal(emptyRes.chunks, 0);
  assert.equal(emptyRes.sha256, sha256Hex(''));

  const preserveClient = createMockClient();
  const crlf = 'line1\r\nline2\r\n';
  const preserved = await putText(baseParams({ content: crlf, eol: 'preserve' }), { client: preserveClient });
  assert.equal(preserved.ok, true);
  assert.equal(preserved.bytes, Buffer.byteLength(crlf, 'utf8'));
  assert.equal(preserved.sha256, sha256Hex(crlf));
});

function detectBash() {
  const candidates = process.platform === 'win32'
    ? [process.env.GIT_BASH, 'C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']
    : ['/bin/bash', '/usr/bin/bash'];
  return candidates.find(candidate => candidate && existsSync(candidate)) || null;
}

function toPosixPath(filePath) {
  if (process.platform !== 'win32') return filePath;
  const resolved = path.resolve(filePath);
  const drive = resolved[0].toLowerCase();
  const rest = resolved.slice(2).replaceAll('\\', '/');
  return `/${drive}${rest}`;
}

test('real bash PTY end-to-end: 8 KB CRLF+Chinese script delivery, LF+sha256+bash -n, and broken-syntax non-overwrite', { timeout: 60000 }, async t => {
  const bashPath = detectBash();
  if (!bashPath) {
    t.skip('No local bash executable found');
    return;
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vtb-put-text-e2e-'));
  const nestedWinDir = path.join(tempDir, 'nested-dir');
  const winTarget = path.join(nestedWinDir, 'deploy-check.sh');
  const posixTarget = toPosixPath(winTarget);

  const canary = 'CANARY_BODY_NOT_FOR_LOGS_778899';
  const scriptLines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '# 中文注释：端到端 8KB 脚本投递测试（含 CRLF 与多字节 UTF-8 字符）',
    `# Canary: ${canary}`,
    'check_item() {',
    '  printf "item=%s status=%s\\n" "$1" "$2"',
    '}',
  ];
  for (let i = 0; i < 140; i++) {
    scriptLines.push(`# 第 ${String(i + 1).padStart(3, '0')} 行：磁盘健康检查与长稳验证脚本注释内容 padding_0123456789`);
    scriptLines.push(`check_item "disk_${i}" "ok" >/dev/null`);
  }
  scriptLines.push('echo "SCRIPT_VALID_OK"');
  const crlfScript = scriptLines.join('\r\n') + '\r\n';
  const expectedLf = crlfScript.replaceAll('\r\n', '\n');
  const expectedBytes = Buffer.byteLength(expectedLf, 'utf8');
  const expectedSha = sha256Hex(expectedLf);
  assert.ok(expectedBytes > 8192, `Expected >8 KB script, got ${expectedBytes} bytes`);

  try {
    await isolated(async ({ cli, env }) => {
      const created = await cli(
        'new', '--name', 'bash-e2e',
        '--program', bashPath, '--', '--norc', '--noprofile',
      );
      const session = created.id;

      const mcp = new Client({ name: 'put-text-e2e', version: '1' });
      await mcp.connect(new StdioClientTransport({
        command: process.execPath,
        args: [cliPath, 'mcp', '--allow-write', '--agent', 'put-text-e2e'],
        cwd,
        env,
      }));

      async function callTool(name, args) {
        const res = await mcp.callTool({ name, arguments: args });
        return { isError: Boolean(res.isError), payload: JSON.parse(res.content[0].text) };
      }

      try {
        const acquired = await callTool('terminal_acquire', { session, ttlMs: 60000 });
        assert.equal(acquired.isError, false);
        const { lease, control: { generation } } = acquired.payload;

        // Wait until bash shell is responsive before invoking terminal_put_text.
        await callTool('terminal_snapshot', { session });
        const ready = await callTool('terminal_input', {
          session,
          lease,
          generation,
          line: "printf '%s%s\\n' BASH_ READY_E2E",
          observe: { text: 'BASH_READY_E2E', timeoutMs: 10000 },
        });
        assert.equal(ready.isError, false);
        assert.equal(ready.payload.reason, 'matched');

        // 1. Deliver valid 8 KB+ CRLF+Chinese script via MCP terminal_put_text.
        const putRes = await callTool('terminal_put_text', {
          session,
          lease,
          generation,
          remotePath: posixTarget,
          content: crlfScript,
          eol: 'lf',
          mode: '0755',
          verifySyntax: 'bash',
          mkdirp: true,
          operationId: randomUUID(),
          timeoutMs: 30000,
        });
        assert.equal(putRes.isError, false, JSON.stringify(putRes.payload));
        assert.equal(putRes.payload.ok, true);
        assert.equal(putRes.payload.remotePath, posixTarget);
        assert.equal(putRes.payload.bytes, expectedBytes);
        assert.equal(putRes.payload.sha256, expectedSha);
        assert.equal(putRes.payload.syntaxCheck, 'passed');
        assert.ok(putRes.payload.chunks >= 6);
        assert.ok(Number.isInteger(putRes.payload.revision));
        assert.ok(!JSON.stringify(putRes.payload).includes(canary));

        // Verify actual file on disk: exact LF bytes, exact SHA-256, zero \r, zero leftover temps.
        const diskBuf = await fs.readFile(winTarget);
        assert.equal(diskBuf.length, expectedBytes);
        assert.equal(diskBuf.includes(0x0d), false, 'Delivered LF file must contain zero CR bytes');
        assert.equal(createHash('sha256').update(diskBuf).digest('hex'), expectedSha);
        assert.equal(diskBuf.toString('utf8'), expectedLf);
        const entriesAfterValid = await fs.readdir(nestedWinDir);
        assert.deepEqual(entriesAfterValid, ['deploy-check.sh']);

        // 2. Attempt to overwrite the SAME existing file with a syntax-broken script.
        const brokenCanary = 'BROKEN_SECRET_CANARY_554433';
        const brokenScript = `#!/usr/bin/env bash\nif [ "$USER" = "${brokenCanary}" ; then\n  echo oops\n`;
        const badRes = await callTool('terminal_put_text', {
          session,
          lease,
          generation,
          remotePath: posixTarget,
          content: brokenScript,
          verifySyntax: 'bash',
          timeoutMs: 30000,
        });
        assert.equal(badRes.isError, true);
        assert.equal(badRes.payload.ok, false);
        assert.equal(badRes.payload.code, 'SYNTAX_ERROR');
        assert.equal(badRes.payload.syntaxCheck, 'failed');
        assert.ok(!JSON.stringify(badRes.payload).includes(brokenCanary));

        // Original 8 KB file on disk MUST remain byte-for-byte untouched and zero temp files left!
        const afterBrokenBuf = await fs.readFile(winTarget);
        assert.deepEqual(afterBrokenBuf, diskBuf, 'Original valid file must remain byte-for-byte untouched');
        const entriesAfterBroken = await fs.readdir(nestedWinDir);
        assert.deepEqual(entriesAfterBroken, ['deploy-check.sh']);

        await callTool('terminal_release', { session, lease });
      } finally {
        await mcp.close();
      }
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
