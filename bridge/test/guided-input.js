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
  '    else if (line === "final") show("Last? ");',
  '    else if (line === "endwait") { show("LAST_PENDING"); const timer = setInterval(() => show("busy"), 40); setTimeout(() => clearInterval(timer), 800); }',
  '    else if (line.startsWith("wrap:")) show("x".repeat(Number(line.slice(5)) - 5) + "Password: ");',
  '    else if (line === "final-private") show("Private? ");',
  '    else if (line === "privatewait") { show("PRIVATE_PENDING"); const timer = setInterval(() => show("busy"), 40); setTimeout(() => clearInterval(timer), 800); }',
  '    else if (line === "secret") show("Password: ");',
  '    else if (line === "slow") { show("SLOW"); const timer = setInterval(() => show("busy"), 40); setTimeout(() => { clearInterval(timer); show("Slow? "); }, 500); }',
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
  let { lease, control } = await operator.call('acquire', { session, agent: 'worker' });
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
    await input('go', plan, 'OPERATION_CONFLICT');
    await toggle(false);
    const disabled = await pending;
    assert.equal(disabled.repliesSent, 0);
    assert.equal(disabled.stopped, 'disabled');
    await toggle(true);
    const wrapped = await input('wrap:' + (await read()).size.cols, [{ prompt: 'ord:', answer: 'forbidden' }]);
    assert.equal(wrapped.repliesSent, 0);
    assert.equal(wrapped.stopped, 'unexpected-prompt');
    await input('go', plan, 'PRIVATE_INPUT_REQUIRED');
    await operator.call('input', { session, lease, generation: control.generation, line: 'go',
      observe: { text: 'First?' } });
    const sensitive = await input('secret', [{ prompt: 'Password:', answer: 'forbidden' }]);
    assert.equal(sensitive.repliesSent, 0);
    await input('go', plan, 'PRIVATE_INPUT_REQUIRED');
    assert.ok(!(await read()).lines.join('').includes('UNEXPECTED'));
    console.log('PASS exact prompts, default off, unexpected prompt, opt-out mid-plan and private prompt');
    // Move the synthetic fixture away from its password screen for the next
    // case. The human viewer changes control during the final observation.
    await operator.call('input', { session, lease, generation: control.generation, line: 'go',
      observe: { text: 'First?' } });
    const human = await peer();
    await human.call('hello', { ...hello, role: 'human' });
    const { viewId } = await human.call('attach', { session, cols: 100, rows: 30 });
    const completing = input('final', [{ prompt: 'Last?', answer: 'endwait' }]);
    await human.call('wait', { session, text: 'LAST_PENDING' });
    await human.call('human-takeover', { viewId });
    await human.call('human-input', { viewId, text: 'HUMAN_ONLY\r' });
    const handedOff = await completing;
    assert.equal(handedOff.repliesSent, 1);
    assert.equal(handedOff.stopped, 'handoff');
    assert.equal(handedOff.snapshot, undefined);
    console.log('PASS final guided observation suppresses human takeover output');
    await human.call('human-grant', { viewId });
    ({ lease, control } = await operator.call('acquire', { session, agent: 'worker', includeSnapshot: true }));
    await new Promise(resolve => setTimeout(resolve, 850));
    const becomingPrivate = input('final-private', [{ prompt: 'Private?', answer: 'privatewait' }]);
    await human.call('wait', { session, text: 'PRIVATE_PENDING' });
    await human.call('human-private', { viewId, active: true });
    const privateReceipt = await becomingPrivate;
    assert.equal(privateReceipt.submitted, true);
    assert.equal(privateReceipt.repliesSent, 1);
    assert.equal(privateReceipt.stopped, 'handoff');
    assert.equal(privateReceipt.snapshot, undefined);
    console.log('PASS partial guided receipt survives an observation restricted by privacy');
  } finally {
    await client.close();
    await toggle(false);
  }
});
