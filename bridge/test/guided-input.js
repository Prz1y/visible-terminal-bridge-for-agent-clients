import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cliPath, cwd, isolated } from './wire.js';

const program = [
  'process.stdin.setRawMode(true);',
  'process.stdin.setEncoding("utf8");',
  'const show = message => process.stdout.write("\\r\\n" + message);',
  'process.stdin.on("data", data => {',
  '  for (const line of data.split(/[\\r\\n]/).filter(Boolean)) {',
  '    if (line === "go") show("First? ");',
  '    else if (line === "yes") show("Second? ");',
  '    else if (line === "blue") show("COMPLETE");',
  '    else if (line === "secret") show("Password: ");',
  '    else if (line === "slow") { show("SLOW"); setTimeout(() => show("Slow? "), 80); }',
  '    else show("UNEXPECTED_" + line);',
  '  }',
  '});',
  'show("PROMPT_READY");',
].join('\n');

await isolated(async ({ env, peer, hello, info }) => {
  // The TUI's operator and the stdio client use the same isolated runtime.
  process.env.VTB_RUNTIME_DIR = env.VTB_RUNTIME_DIR;
  const { setGuided } = await import('../src/guided.js');
  const operator = await peer();
  await operator.call('hello', { ...hello, role: 'control' });
  const { id: session } = await operator.call('create', { program: process.execPath, args: ['-e', program], cwd });
  assert.ok((await operator.call('wait', { session, text: 'PROMPT_READY' })).matched);
  const toggle = enabled => setGuided(info.brokerInstanceId, session, enabled);
  const { lease, control } = await operator.call('acquire', { session, agent: 'worker' });
  const client = new Client({ name: 'replies', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cliPath, 'mcp', '--compact', '--allow-write', '--agent', 'worker'], cwd, env,
  }));
  const plan = [{ prompt: 'First?', answer: 'yes' }, { prompt: 'Second?', answer: 'blue' }];
  const read = () => operator.call('snapshot', { session });
  const input = async (line, replies = plan, error) => {
    const expectRevision = (await read()).revision;
    const response = await client.callTool({ name: 'terminal_input', arguments: {
      session, line, lease, replies, expectRevision, generation: control.generation, operationId: randomUUID(),
    } });
    const result = JSON.parse(response.content[0].text);
    assert.equal(Boolean(response.isError), Boolean(error), result.code);
    if (error) assert.equal(result.code, error);
    return result;
  };
  try {
    await input('go', plan, 'GUIDED_DISABLED');
    assert.ok(!(await read()).lines.join('').includes('First?'));
    await toggle(true);
    const done = await input('go');
    assert.equal(done.repliesSent, 2);
    assert.equal(done.stopped, undefined);
    assert.ok(done.snapshot.lines.includes('COMPLETE'));
    const mismatch = await input('go', [{ prompt: 'Wrong?', answer: 'forbidden' }]);
    assert.equal(mismatch.repliesSent, 0);
    assert.equal(mismatch.stopped, 'unexpected-prompt');
    const pending = input('slow', [{ prompt: 'Slow?', answer: 'forbidden' }]);
    await operator.call('wait', { session, text: 'SLOW' });
    await toggle(false);
    const disabled = await pending;
    assert.equal(disabled.repliesSent, 0);
    assert.equal(disabled.stopped, 'disabled');
    await toggle(true);
    const sensitive = await input('secret', [{ prompt: 'Password:', answer: 'forbidden' }]);
    assert.equal(sensitive.repliesSent, 0);
    await input('go', plan, 'PRIVATE_INPUT_REQUIRED');
    assert.ok(!(await read()).lines.join('').includes('UNEXPECTED'));
    console.log('PASS exact prompts, default off, unexpected prompt, opt-out mid-plan and private prompt');
  } finally {
    await client.close();
    await toggle(false);
  }
});
