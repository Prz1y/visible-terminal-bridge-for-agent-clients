import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pty from 'node-pty';
import xterm from '@xterm/headless';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const exec = promisify(execFile);
const directory = fileURLToPath(new URL('../', import.meta.url));
const cliPath = path.join(directory, 'src', 'cli.js');
const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'vtb-smoke-'));
const env = { ...process.env, VTB_RUNTIME_DIR: runtime };
const windows = process.platform === 'win32';
const shell = windows ? 'powershell.exe' : '/bin/sh';
let viewer;
let viewerExited = false;
let mcp;
let passed = false;

async function cli(...args) {
  const { stdout } = await exec(process.execPath, [cliPath, ...args], {
    cwd: directory, env, windowsHide: true, timeout: 20000, maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

async function expectError(code, ...args) {
  await assert.rejects(() => cli(...args), error => {
    assert.equal(JSON.parse(error.stderr).error.code, code);
    return true;
  });
}

async function eventually(check, description, timeout = 8000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${description}`);
}

async function waitText(session, text) {
  const result = await cli('wait', session, '--text', text, '--timeout', '8000');
  assert.equal(result.matched, true, `Expected screen text ${text}`);
  return result.snapshot;
}

async function mcpStart(write) {
  const client = new Client({ name: 'bridge-smoke-client', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cliPath, 'mcp', ...(write ? ['--allow-write'] : []), '--agent', 'smoke-mcp'],
    cwd: directory, env, stderr: 'pipe',
  }));
  return client;
}

async function mcpCall(name, args = {}) {
  const result = await mcp.callTool({ name, arguments: args });
  assert.equal(Boolean(result.isError), false, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

try {
  const created = await cli('new', '--name', 'smoke-shell', '--program', shell, '--', ...(windows ? ['-NoLogo', '-NoProfile'] : []));
  const session = created.id;
  const leaseA = (await cli('acquire', session, '--agent', 'smoke-cli-a')).lease;
  const before = await cli('read', session);
  const initial = windows
    ? "$bridgeValue=41; Write-Output ('BRIDGE_'+'AGENT_A')"
    : "bridgeValue=41; printf '%s%s\\n' BRIDGE_ AGENT_A";
  await cli('line', session, '--lease', leaseA, '--text', initial);
  const first = await waitText(session, 'BRIDGE_AGENT_A');
  assert.equal(first.pid, created.pid);
  const delta = await cli('read', session, '--since', String(before.revision));
  assert.equal(delta.incremental, true);
  assert.ok(delta.changes.some(change => change.text.includes('BRIDGE_AGENT_A')));
  await expectError('AGENT_CONTROL', 'acquire', session, '--agent', 'smoke-cli-b');
  await expectError('SESSIONS_RUNNING', 'stop');
  console.log('PASS CLI session persistence, incremental reading, and exclusive agent lease');

  // Launch the actual human client inside a second PTY. Its rendered ANSI
  // frames are parsed again here to verify what a visible terminal receives.
  const visible = new xterm.Terminal({ cols: 120, rows: 35, allowProposedApi: true });
  viewer = pty.spawn(process.execPath, [cliPath, 'attach', session], { cols: 120, rows: 35, cwd: directory, env });
  viewer.onData(data => visible.write(data));
  viewer.onExit(() => { viewerExited = true; });
  const visibleText = () => {
    const buffer = visible.buffer.active;
    return Array.from({ length: visible.rows }, (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) || '').join('\n');
  };
  const statusLine = () => visible.buffer.active.getLine(visible.buffer.active.baseY + visible.rows - 1)?.translateToString(true) || '';
  await eventually(() => visibleText().includes('BRIDGE_AGENT_A'), 'agent output in the attached human view');
  await eventually(async () => {
    const { size } = await cli('read', session);
    return size.cols === 120 && size.rows === 34;
  }, 'human viewer resize with one reserved status row');
  await eventually(() => statusLine().includes('Control: Agent (smoke-cli-a)') && statusLine().includes('Ctrl+] g Grant'),
    'the bottom status bar displays the active agent and shortcut hints');
  assert.ok(visible.buffer.active.cursorY < visible.rows - 1, 'The shell cursor remains above the status bar');
  assert.equal((await cli('read', session)).control.owner, 'agent', 'Passive viewing must preserve the current lease');
  // A focus event is generated by the viewing terminal, not by the human.
  viewer.write('\x1b[I');
  viewer.write('\x1b[O');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal((await cli('read', session)).control.owner, 'agent');

  const human = windows
    ? "Write-Output ('BRIDGE_HUMAN_'+$bridgeValue)"
    : "printf '%s%s\\n' BRIDGE_HUMAN_ \"$bridgeValue\"";
  viewer.write(human[0]);
  await eventually(async () => (await cli('read', session)).control.owner === 'human', 'automatic human takeover');
  await eventually(() => statusLine().includes('Control: Human'), 'the status bar updates when a human takes control');
  await expectError('LEASE_REVOKED', 'line', session, '--lease', leaseA, '--text', 'echo UNEXPECTED_WRITE');
  await expectError('HUMAN_CONTROL', 'acquire', session, '--agent', 'smoke-cli-b');
  viewer.write(`${human.slice(1)}\r`);
  assert.equal((await waitText(session, 'BRIDGE_HUMAN_41')).pid, created.pid);
  await eventually(() => visibleText().includes('BRIDGE_HUMAN_41'), 'human result on the visible viewer');
  viewer.write('\x1d');
  await eventually(() => statusLine().includes('Prefix: g Grant'), 'the prefix menu appears in the bottom bar');
  viewer.write('g');
  await eventually(async () => (await cli('read', session)).control.owner === 'available', 'explicit human grant');
  await eventually(() => statusLine().includes('Control: Available'), 'the status bar displays the available state');
  const leaseB = (await cli('acquire', session, '--agent', 'smoke-cli-b')).lease;
  assert.notEqual(leaseA, leaseB);
  await eventually(() => statusLine().includes('Control: Agent (smoke-cli-b)'), 'the status bar displays the new agent');
  await cli('line', session, '--lease', leaseB, '--text', windows
    ? "Write-Output ('BRIDGE_RESUMED_'+($bridgeValue+1))"
    : "printf '%s%s\\n' BRIDGE_RESUMED_ \"$((bridgeValue+1))\"");
  await waitText(session, 'BRIDGE_RESUMED_42');
  console.log('PASS actual attach client, human priority, stale-lease rejection and explicit handoff');

  visible.resize(110, 24);
  viewer.resize(110, 24);
  await eventually(async () => {
    const { size } = await cli('read', session);
    return size.cols === 110 && size.rows === 23;
  }, 'the PTY follows the resized content viewport');
  await eventually(() => statusLine().includes('Control: Agent (smoke-cli-b)'), 'the status bar follows the bottom row on resize');
  assert.ok(visible.buffer.active.cursorY < visible.rows - 1);
  console.log('PASS ownership and shortcut status bar, prefix indicator, cursor placement and resize');

  await cli('line', session, '--lease', leaseB, '--text', 'node test/tui-fixture.js');
  const tui = await waitText(session, 'BRIDGE_TUI_READY');
  assert.equal(tui.buffer, 'alternate');
  await eventually(() => visibleText().includes('BRIDGE_TUI_READY'), 'TUI in the human view');
  assert.equal(tui.size.rows, 23);
  assert.ok(statusLine().includes('Control: Agent (smoke-cli-b)'), 'The status bar stays visible in a full-screen TUI');
  assert.ok(tui.lines.every(line => !line.includes('Control: Agent')), 'The PTY screen excludes the viewer status bar');
  await cli('key', session, '--lease', leaseB, 'left');
  await waitText(session, 'BRIDGE_TUI_LEFT');
  await cli('key', session, '--lease', leaseB, 'tab');
  await waitText(session, 'BRIDGE_TUI_TAB');
  await cli('key', session, '--lease', leaseB, 'esc');
  await waitText(session, 'BRIDGE_TUI_ESC');
  await cli('key', session, '--lease', leaseB, 'ctrl-c');
  await eventually(async () => (await cli('read', session)).buffer === 'normal', 'TUI exit by Ctrl+C');
  await cli('release', session, '--lease', leaseB);
  console.log('PASS alternate-screen TUI, cursor/key interaction and Ctrl+C');

  mcp = await mcpStart(false);
  const readTools = (await mcp.listTools()).tools.map(tool => tool.name);
  assert.deepEqual(readTools.sort(), ['terminal_list', 'terminal_snapshot', 'terminal_wait']);
  assert.equal((await mcpCall('terminal_snapshot', { session })).pid, created.pid);
  await mcp.close();
  mcp = await mcpStart(true);
  const leaseMcp = (await mcpCall('terminal_acquire', { session })).lease;
  await mcpCall('terminal_input', { session, lease: leaseMcp, line: windows
    ? "Write-Output ('BRIDGE_'+'MCP_OK')" : "printf '%s%s\\n' BRIDGE_ MCP_OK" });
  assert.equal((await mcpCall('terminal_wait', { session, text: 'BRIDGE_MCP_OK' })).matched, true);
  assert.equal((await mcpCall('terminal_snapshot', { session })).pid, created.pid);
  await mcpCall('terminal_release', { session, lease: leaseMcp });

  const createdViaMcp = await mcpCall('terminal_create', { name: 'smoke-mcp-created',
    program: windows ? 'cmd.exe' : '/bin/sh', args: windows ? ['/d', '/q'] : [], cwd: directory });
  await mcp.close();
  mcp = undefined;
  assert.equal((await cli('read', createdViaMcp.id)).pid, createdViaMcp.pid);
  console.log('PASS real stdio MCP discovery, read-only default, session creation and cross-client operation');

  const secondSession = createdViaMcp.id;
  const secondLease = (await cli('acquire', secondSession, '--agent', 'smoke-cli-second')).lease;
  await cli('line', secondSession, '--lease', secondLease, '--text', 'echo BRIDGE_SECOND_SHELL_OK');
  await eventually(async () => (await cli('read', secondSession)).lines.some(line => line.trim() === 'BRIDGE_SECOND_SHELL_OK'),
    'the second shell actually emitted its command output');
  await cli('line', secondSession, '--lease', secondLease, '--text', 'exit');
  await eventually(async () => (await cli('read', secondSession)).status === 'exited', 'second shell exit');
  console.log(`PASS managed ${windows ? 'Windows CMD' : 'second Unix shell'} session`);

  await assert.rejects(() => exec(process.execPath, [cliPath, 'list'], { cwd: directory,
    env: { ...env, CODEX_PERMISSION_PROFILE: ':workspace' }, windowsHide: true }), error => {
    assert.equal(JSON.parse(error.stderr).error.code, 'RESTRICTED_PROFILE');
    return true;
  });
  console.log('PASS restricted Codex profile is rejected');

  viewer.write('\x1dd');
  await eventually(() => viewerExited, 'human viewer detach');
  visible.dispose();
  assert.equal((await cli('read', session)).pid, created.pid);
  await cli('close', session);
  await eventually(async () => (await cli('read', session)).status === 'exited', 'PTY process shutdown');
  await cli('stop');
  await eventually(async () => {
    try { await fs.access(path.join(runtime, 'broker.json')); return false; }
    catch (error) { return error.code === 'ENOENT'; }
  }, 'broker registration removal');
  console.log('PASS viewer detach preserves the PTY and explicit shutdown removes the broker registration');
  passed = true;
} catch (error) {
  console.error(error);
  console.error(`Isolated runtime retained for diagnosis: ${runtime}`);
} finally {
  await mcp?.close().catch(() => {});
  if (viewer && !viewerExited) {
    viewer.write('\x1dd');
    await new Promise(resolve => setTimeout(resolve, 300));
    if (!viewerExited) viewer.kill();
  }
  // Cleanup is confined to this test's uniquely created broker and sessions.
  try {
    const sessions = await cli('list');
    for (const session of sessions.filter(value => value.status === 'running')) await cli('close', session.id);
    await eventually(async () => (await cli('list')).every(value => value.status === 'exited'), 'test-session cleanup', 4000);
    await cli('stop');
  } catch { /* The broker may already have stopped. */ }
  if (passed) {
    for (const name of ['broker.log', 'broker.json']) await fs.rm(path.join(runtime, name), { force: true });
    await fs.rmdir(runtime).catch(() => {});
  }
  // node-pty on Windows can keep native worker handles after a PTY exits.
  process.exit(passed ? 0 : 1);
}
