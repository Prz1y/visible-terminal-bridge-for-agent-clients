import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { cwd, exec, isolatedEnvironment } from './wire.js';

const npm = process.env.npm_execpath;
assert.ok(npm, 'Run with npm run test:package');
const root = await mkdtemp(join(tmpdir(), 'vtb-package-'));
const stage = join(root, 'artifacts');
const prefix = join(root, 'install');
const env = isolatedEnvironment(join(root, 'runtime'));
const run = async (entry, ...args) => {
  const { stdout } = await exec(process.execPath, [entry, ...args],
    { cwd, env, windowsHide: true, timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
  return stdout.trim();
};
const pkg = JSON.parse(await run('scripts/package.js', stage));
await run(npm, 'install', '--prefix', prefix, '--no-audit', '--no-fund', '--prefer-offline', pkg.path);
const modules = join(prefix, 'node_modules');
const installed = join(modules, 'visible-terminal-bridge');
const cli = join(installed, 'src', 'cli.js');
const info = JSON.parse(await run(cli, 'info'));
assert.equal(info.brokerRunning, false);
assert.equal(info.runtimeDirectory, env.VTB_RUNTIME_DIR);
assert.equal(info.version, pkg.version);
// Node resolves the entry module through /var -> /private/var on macOS.
assert.equal(await realpath(info.cliPath), await realpath(cli));
assert.ok((await run(cli, '--help')).includes('renew'));
await access(join(modules, '.bin', process.platform === 'win32' ? 'vt-bridge.cmd' : 'vt-bridge'));
await access(join(modules, '.bin', process.platform === 'win32' ? 'vtbtui.cmd' : 'vtbtui'));
assert.match(await run(join(installed, 'src', 'tui.js'), '--help'), /vtbtui/);
for (const name of ['examples/client.mjs', 'src/capture.bash', 'src/capture-windows.ps1', 'src/capture-windows-runner.js', 'LICENSE', 'npm-shrinkwrap.json', 'README.md', 'README.zh-CN.md', 'PROTOCOL.md', 'RELEASE.md']) await access(join(installed, name));
const guides = (await readdir(join(cwd, '..', 'doc', 'bridge'))).filter(name => name.endsWith('.md'));
for (const name of guides) {
  const other = name.endsWith('.zh-CN.md') ? name.replace(/\.zh-CN\.md$/, '.md') : name.replace(/\.md$/, '.zh-CN.md');
  assert.ok(guides.includes(other), 'Missing translated guide ' + other);
  await access(join(installed, name));
}
const schema = JSON.parse(await readFile(join(installed, 'protocol.schema.json'), 'utf8'));
assert.ok(schema.$defs['request.hello'] && schema.$defs['request.subscribe']);
assert.deepEqual(JSON.parse(await run(join(installed, 'src', 'schema.js'))), schema);
const mcpExample = JSON.parse(await readFile(join(cwd, '..', 'doc', 'antigravity', 'mcp_config.example.json'), 'utf8'));
const vtbServer = mcpExample?.mcpServers?.['visible-terminal-bridge'];
assert.ok(vtbServer && typeof vtbServer.command === 'string' && vtbServer.command.length > 0);
assert.ok(Array.isArray(vtbServer.args) && vtbServer.args.includes('mcp') && vtbServer.args.includes('--compact'));
assert.ok(vtbServer.env && typeof vtbServer.env === 'object');
for (const key of ['VTB_RUNTIME_DIR', 'VTB_CREDENTIAL_FILE', 'VTB_BROKER_INSTANCE_ID', 'VTB_AUTO_TAKEOVER']) {
  assert.equal(typeof vtbServer.env[key], 'string', 'Missing mcp_config.example.json env key ' + key);
}
console.log('PASS clean prefix install, CLI, export, mcp_config.example.json and public sample', pkg.version, pkg.files, 'files');
await assert.rejects(access(env.VTB_RUNTIME_DIR), { code: 'ENOENT' });
const started = JSON.parse(await run(cli, 'start'));
assert.equal(started.runtimeId, info.runtimeId);
env.VTB_BROKER_INSTANCE_ID = started.brokerInstanceId;
let session;
try {
  // Let the collector create the file before the PTY emits its final line.
  const capture = join(root, 'package-output.vt');
  session = JSON.parse(await run(cli, 'new', '--capture-output', '--program', process.execPath, '--', '-e', [
    "const fs = require('node:fs');",
    "console.log('PACKAGE_READY');",
    "const timer = setInterval(() => {",
    "  if (!fs.existsSync(process.argv[1])) return;",
    "  clearInterval(timer); console.log('FOLLOW_DONE');",
    "}, 50);",
    "setTimeout(() => process.exit(2), 60000).unref();",
  ].join('\n'), capture));
  const ready = JSON.parse(await run(cli, 'wait', session.id, '--text', 'PACKAGE_READY'));
  assert.equal(ready.matched, true);
  assert.equal(ready.snapshot.pid, session.pid);
  await assert.rejects(run(cli, 'stop'), error => JSON.parse(error.stderr).error.code === 'SESSIONS_RUNNING');
  console.log('PASS installed PTY, guarded instance and active upgrade refusal');
  const receipt = JSON.parse(await run(cli, 'output', session.id, '--save', capture, '--follow'));
  const page = JSON.parse(await run(cli, '--compact', 'output', session.id));
  assert.equal(receipt.status, 'exited');
  assert.equal(receipt.exit.exitCode, 0);
  assert.equal(receipt.bytes, page.end);
  assert.ok(!page.gap && !page.more && page.text.includes('FOLLOW_DONE'));
  await assert.rejects(run(cli, 'output', session.id, '--save', capture), error => JSON.parse(error.stderr).error.code === 'EEXIST');
  assert.equal(await readFile(capture, 'utf8'), page.text);
  console.log('PASS installed follow includes the last line and refuses to overwrite an existing file');
} finally {
  if (session) await run(cli, 'close', session.id);
  await run(cli, 'stop');
}
for (let attempt = 0; attempt < 100; attempt++) {
  try { process.kill(started.pid, 0); }
  catch (error) { if (error.code === 'ESRCH') break; throw error; }
  await delay(50);
}
assert.throws(() => process.kill(started.pid, 0), { code: 'ESRCH' });
await run(npm, 'uninstall', '--prefix', prefix, '--no-audit', '--no-fund', 'visible-terminal-bridge');
await assert.rejects(access(cli), { code: 'ENOENT' });
await assert.rejects(access(join(env.VTB_RUNTIME_DIR, 'broker.json')), { code: 'ENOENT' });
console.log('PASS uninstall scoped to disposable prefix; package preserved in', stage);
