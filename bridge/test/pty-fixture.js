import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';

const output = process.stdout;
assert.ok(process.stdin.isTTY && output.isTTY);
// The Windows temp root and the working directory may use short and long aliases.
assert.equal(realpathSync.native('.'), realpathSync.native(process.env.VTB_RUNTIME_DIR));
assert.deepEqual(process.argv.slice(2), ['two words', '', 'last']);
assert.ok(process.env.VTB_TEST_INPUT === 'synthetic');
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
output.write('\x1b[?1049h\x1b[2J\x1b[H');
function report() {
  output.write('READY ' + process.pid + ' ' + output.columns + 'x' + output.rows + '\r\n');
}
output.on('resize', report);
report();

let bytes = 0;
let flooding = false;
function flood() {
  if (!flooding) return;
  const line = 'FLOOD ' + bytes + ' ' + 'x'.repeat(45) + '\r\n';
  const chunk = line.repeat(64);
  bytes += chunk.length;
  if (output.write(chunk)) setImmediate(flood);
  else output.once('drain', flood);
}

let keys = '';
process.stdin.on('data', data => {
  keys += data;
  if (/\x1b[\[O]D/.test(keys)) {
    output.write('LEFT\r\n');
    keys = '';
  }
  if (data.includes('f') && !flooding) {
    flooding = true;
    flood();
  }
  if (data.includes('\x03')) {
    flooding = false;
    output.write('\x1b[?1049l\r\nCONTROL ' + bytes + '\r\n');
    for (let n = 0; n < 10; n++) output.write('TAIL ' + n + '\r\n');
    process.stdin.setRawMode(false);
    process.stdin.pause();
    process.exitCode = 23;
  }
});
