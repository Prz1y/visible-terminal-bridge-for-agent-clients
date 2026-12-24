// Preload for the disposable broker in lease-wire. Never change the OS clock.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

if (process.argv[2] === '--auto' && path.basename(process.argv[1]) === 'broker.js') {
  const offset = path.join(process.env.VTB_RUNTIME_DIR, 'clock-offset');
  const now = Date.now;
  Date.now = () => now() + (existsSync(offset) ? Number(readFileSync(offset, 'utf8')) : 0);
}
