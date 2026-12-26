import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cleanCaptureLogs, cliPath, cwd, exec, isolated } from './wire.js';

if (process.platform !== 'win32') {
  console.log('SKIP Windows capture');
} else await isolated(async ({ env, cli, peer, hello }) => {
  const client = new Client({ name: 'windows-receipt-test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cliPath, 'mcp', '--allow-write', '--compact'], cwd, env }));
  async function call(method, args, error) {
    const response = await client.callTool({ name: 'terminal_' + method, arguments: args });
    const result = JSON.parse(response.content[0].text);
    if (error) {
      assert.equal(result.code, error);
      assert.equal(response.isError, true);
    } else {
      assert.ok(!response.isError, JSON.stringify(result));
    }
    return result;
  }
  const where = path.join(process.env.SystemRoot, 'System32', 'where.exe');
  const pwsh = spawnSync(where, ['$PATH:pwsh.exe'], { windowsHide: true, encoding: 'utf8' }).stdout?.trim().split(/\r?\n/u)[0];
  const windowsPowerShell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const shells = [[windowsPowerShell, 'powershell', 'Windows PowerShell 5.1'], ...(pwsh ? [[pwsh, 'powershell', 'PowerShell 7']] : []),
    [path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), 'cmd', 'CMD']];
  const requested = process.argv.slice(2).map(value => value.toLowerCase());
  const selected = requested.length ? shells.filter(([program]) => requested.includes(path.basename(program).toLowerCase())) : shells;
  assert.ok(selected.length, 'No requested Windows shell available');
  if (!pwsh) console.log('SKIP PowerShell 7 (pwsh.exe absent)');
  const native = code => `node.exe -e "${code}"`;
  try {
    for (const [program, capture, label] of selected) {
      const ps = capture === 'powershell';
      const { id: session } = await cli('new', '--program', program, '--capture-output', '--cwd', cwd, '--', ...(ps ? ['-NoLogo', '-NoProfile'] : ['/d', '/q', '/v:off']));
      const binding = { session, conversationId: randomUUID() };
      const acquired = await call('acquire', { ...binding, includeSnapshot: true });
      const base = { ...binding, lease: acquired.lease, generation: acquired.control.generation };
      const setup = await call('input', { ...base, line: ps ? "$env:VTB_TEST_CONTEXT='preserved'; $d='caller-variable'; $paths=@($PWD.Path,'vtb-missing-mixed'); Write-Host ('REA'+'DY')" : 'set VTB_TEST_CONTEXT=preserved&set ERRORLEVEL=99&echo REA^DY',
        observe: { text: 'READY', settleQuietMs: 250, timeoutMs: 10000 } });
      assert.equal(setup.reason, 'matched', label);
      async function mcp(line, fields = {}, error) {
        await delay(150);
        const screen = await call('snapshot', binding);
        return call('input', { ...base, capture, line, operationId: randomUUID(), expectRevision: screen.revision, ...fields }, error);
      }
      async function viaCli(line) {
        await delay(150);
        const { revision } = await cli('read', session, '--conversation-id', binding.conversationId);
        const invocation = exec(process.execPath, [cliPath, '--compact', 'line', session, '--text', line,
          '--capture', capture, '--operation-id', randomUUID(), '--lease-stdin', '--conversation-id', binding.conversationId,
          '--generation', String(base.generation), '--expect', String(revision), '--timeout', '20000'], { cwd, env, windowsHide: true });
        invocation.child.stdin.end(base.lease);
        return JSON.parse((await invocation).stdout);
      }
      function completed(result, exitCode, succeeded) {
        assert.equal(result.state, 'completed', `${label} ${JSON.stringify(result)}`);
        assert.equal(result.exitCode, exitCode, label);
        assert.equal(result.succeeded, succeeded, label);
        assert.equal(result.logsComplete, true, label);
      }

      const unsupported = ps ? "Write-Output 'U'; Write-Error 'V'" : 'echo UNSAFE&echo SECOND';
      await mcp(unsupported, {}, 'CAPTURE_UNAVAILABLE');
      const failed = await viaCli(native('process.exit(7)'));
      completed(failed, 7, false);
      assert.equal(failed.stdout, '');
      assert.equal(failed.stderr, '');
      const warning = await mcp(native("process.stdout.write(process.env.VTB_TEST_CONTEXT);process.stderr.write('warning')"));
      completed(warning, 0, true);
      assert.equal(warning.stdout, 'preserved');
      assert.equal(warning.stderr, 'warning');
      const location = await mcp(native('process.stdout.write(process.cwd())'));
      completed(location, 0, true);
      assert.equal(path.resolve(location.stdout), path.resolve(cwd));
      if (ps) {
        const cmdlet = await mcp("Write-Output '中文'");
        completed(cmdlet, null, true);
        assert.equal(cmdlet.stdout, '中文\r\n');
        assert.equal(cmdlet.stderr, '');
        const variable = await mcp('Write-Output $d');
        completed(variable, null, true);
        assert.equal(variable.stdout, 'caller-variable\r\n');
        const callerScope = await mcp('Write-Output $script:d');
        completed(callerScope, null, true);
        assert.equal(callerScope.stdout, 'caller-variable\r\n');
        const namedAlias = await mcp("echo -InputObject 'named-alias'");
        completed(namedAlias, null, true);
        assert.equal(namedAlias.stdout, 'named-alias\r\n');
        const quotedNative = await mcp(`& "${process.execPath}" -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' 'a b' '' 'q"r'`);
        completed(quotedNative, 0, true);
        assert.deepEqual(JSON.parse(quotedNative.stdout), ['a b', '', 'q"r']);
        const literalNative = await mcp(`${native('process.stdout.write(JSON.stringify(process.argv.slice(1)))')} value -x: arg -y:foo 0001 "$d" $script:d`);
        completed(literalNative, 0, true);
        assert.deepEqual(JSON.parse(literalNative.stdout), ['value', '-x:', 'arg', '-y:foo', '0001', 'caller-variable', 'caller-variable']);
        const arrayNative = await mcp(`${native('process.stdout.write(JSON.stringify(process.argv.slice(1)))')} $paths`);
        completed(arrayNative, null, false);
        assert.match(arrayNative.stderr, /scalar native arguments/u);
        const nonTerminating = await mcp("Write-Error 'expected-nonterminating'");
        completed(nonTerminating, null, false);
        assert.equal(nonTerminating.stdout, '');
        assert.match(nonTerminating.stderr, /expected-nonterminating/u);
        const terminating = await mcp("Get-Item -LiteralPath 'vtb-missing-terminating' -ErrorAction Stop");
        completed(terminating, null, false);
        assert.match(terminating.stderr, /vtb-missing-terminating/u);
        const mixed = await mcp('Get-Item -LiteralPath $paths');
        completed(mixed, null, false);
        assert.match(mixed.stdout, /bridge/u);
        assert.match(mixed.stderr, /vtb-missing-mixed/u);
        if (label === 'PowerShell 7') {
          const record = await mcp('Get-Error -Newest 1');
          completed(record, null, true);
          assert.match(await readFile(path.join(record.logs, 'stdout'), 'utf8'), /vtb-missing-mixed/u);
          assert.equal(record.stderr, '');
        }
        const warningOnly = await mcp("Write-Warning 'warning-stream'");
        completed(warningOnly, null, true);
        assert.equal(warningOnly.stdout, '');
        assert.equal(warningOnly.stderr, '');
        await mcp('Write-Output "$(Get-Date)"', {}, 'CAPTURE_UNAVAILABLE');
        const escaped = await mcp('Write-Output "`$(literal)"');
        completed(escaped, null, true);
        assert.equal(escaped.stdout, '$(literal)\r\n');
        const missing = await mcp('vtb-missing-executable.exe');
        completed(missing, null, false);
        assert.match(missing.stderr, /vtb-missing-executable/u);
        const scope = await call('input', { ...base, line: "if (!(Get-Command Assert-VtbCaptureScalar -ErrorAction SilentlyContinue)) { Write-Host ('SC'+'OPEOK') }",
          observe: { text: 'SCOPEOK', settleQuietMs: 250, timeoutMs: 10000 } });
        assert.equal(scope.reason, 'matched', label);
      } else {
        const builtin = await mcp('echo 中文');
        completed(builtin, 0, true);
        assert.equal(builtin.stdout, '中文\r\n');
        assert.equal(builtin.stderr, '');
        const internalFailure = await mcp('dir /b vtb-missing-cmd-file');
        completed(internalFailure, 1, false);
        assert.ok(internalFailure.stderr.length);
        const internalStatus = await mcp('exit /b 9');
        completed(internalStatus, 9, false);
      }
      // One authenticated observer keeps the frequent live-output samples
      // independent of connection setup. Actual capture still uses MCP and
      // CLI; this only reads the PTY bytes from the test harness.
      const observer = await peer();
      await observer.call('hello', hello);
      const before = await observer.call('output', { session, limit: 0 });
      let finished = false;
      const timed = mcp(native("process.stdout.write('start-'+process.pid+'\\n');setTimeout(()=>{process.stderr.write('after-wait');},2000)")).finally(() => { finished = true; });
      // An actual PID distinguishes the live child output from PTY command echo.
      let visible = false;
      for (let i = 0; i < 100 && !finished; i++) {
        await delay(100);
        const out = await observer.call('output', { session, after: before.end, limit: 262144 });
        if (/start-\d+/u.test(out.text)) { visible = !finished; break; }
      }
      const timedResult = await timed;
      assert.ok(visible, `${label}: did not see live output before the receipt`);
      completed(timedResult, 0, true);
      assert.match(timedResult.stdout, /^start-\d+\n$/u);
      assert.equal(timedResult.stderr, 'after-wait');

      const long = await mcp(native("process.stdout.write('中文'.repeat(1000));process.stderr.write('错误'.repeat(1100))"));
      completed(long, 0, true);
      for (const [key, source] of [['stdout', '中文'.repeat(1000)], ['stderr', '错误'.repeat(1100)]]) {
        assert.equal(long.truncated[key], true);
        assert.ok(Buffer.byteLength(long[key]) <= 2048 && source.endsWith(long[key]) && long[key].length > 0);
        assert.equal(await readFile(path.join(long.logs, key), 'utf8'), source);
      }

      const interruptBefore = await observer.call('output', { session, limit: 0 });
      const running = mcp(native("process.stdout.write('interrupt-'+process.pid+'\\n');setInterval(()=>{},1000)"), { observe: { timeoutMs: 8000 } });
      let childPid;
      for (let i = 0; i < 60; i++) {
        await delay(100);
        const out = await observer.call('output', { session, after: interruptBefore.end, limit: 262144 });
        const match = /interrupt-(\d+)/u.exec(out.text);
        if (match) { childPid = Number(match[1]); break; }
      }
      assert.ok(childPid, `${label}: no live child PID`);
      await call('input', { ...base, keys: ['ctrl-c'] });
      const interrupted = await running;
      assert.ok(['completed', 'unknown'].includes(interrupted.state), JSON.stringify(interrupted));
      // The interrupted command must not survive as a hidden process, even
      // when it is a grandchild of the CMD capture wrapper.
      let alive = true;
      for (let i = 0; i < 50 && alive; i++) {
        try { process.kill(childPid, 0); } catch (error) { if (error.code !== 'ESRCH') throw error; alive = false; }
        if (alive) await delay(100);
      }
      assert.equal(alive, false, `${label}: Ctrl+C left child ${childPid} running`);
      const resumed = await mcp(native("process.stdout.write('resumed')"));
      completed(resumed, 0, true);
      assert.equal(resumed.stdout, 'resumed');
      console.log(`PASS ${label}: CLI and MCP, native statuses, independent streams, full Unicode logs, bounded previews, inherited context, live output and Ctrl+C`);
      observer.socket.destroy();
      await call('release', { ...binding, lease: base.lease });
      await cli('close', session);
    }
  } finally {
    await client.close();
    await cleanCaptureLogs(env.VTB_RUNTIME_DIR);
  }
});
