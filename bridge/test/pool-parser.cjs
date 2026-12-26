const fs = require('node:fs');
const path = require('node:path');

// Test-only parser gate. Hold one genuine PTY output callback so the real
// broker reports queued input deterministically on fast and slow machines.
if (path.basename(process.argv[1] ?? '') === 'broker.js' && process.env.VTB_RUNTIME_DIR) {
  const { Terminal } = require('@xterm/headless');
  const write = Terminal.prototype.write;
  const base = path.join(process.env.VTB_RUNTIME_DIR, 'pool-fixture');
  const marker = 'POOL_BLOCK_PARSER';
  let tail = '', held = false;
  Terminal.prototype.write = function (data, callback) {
    const text = tail + String(data);
    tail = text.slice(-marker.length);
    if (held || !text.includes(marker)) return write.call(this, data, callback);
    held = true;
    fs.writeFileSync(base + '.gate-ready', 'ready');
    const deadline = Date.now() + 30000;
    const timer = setInterval(() => {
      if (!fs.existsSync(base + '.gate-release') && Date.now() < deadline) return;
      clearInterval(timer);
      write.call(this, data, callback);
    }, 10);
  };
}
