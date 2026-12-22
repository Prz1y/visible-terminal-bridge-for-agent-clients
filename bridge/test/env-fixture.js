// Only the one-use synthetic value's digest is supplied as a test expectation.
import { createHash } from 'node:crypto';

const value = process.env.VTB_TEST_SECRET;
const valid = value && createHash('sha256').update(value).digest('hex') === process.argv[2] &&
  ![...process.argv, ...process.execArgv].some(arg => arg.includes(value)) &&
  (process.platform !== 'win32' || process.env.WSLENV?.split(':').includes('VTB_TEST_SECRET/u'));
console.log('history\r\n'.repeat(40));
console.log(valid ? 'ENV_OK' : 'ENV_FAILED');
process.exitCode = valid ? 0 : 1;
