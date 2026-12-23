import assert from 'node:assert/strict';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const label = process.argv[2];
assert.ok(['first', 'second', 'crash'].includes(label));
assert.equal(realpathSync.native('.'), realpathSync.native(path.join(process.env.VTB_RUNTIME_DIR, label)));
assert.ok(process.env.VTB_FIXTURE_LABEL === label);
console.log('READY', label, process.pid);
const timer = setInterval(() => {
  if (!existsSync('continue')) return;
  clearInterval(timer);
  console.log('CONTINUED', label, process.pid);
  writeFileSync('done', String(process.pid));
}, 50);
// Bound even an orphaned fixture in a failed crash test.
setTimeout(() => process.exit(19), 90000).unref();
