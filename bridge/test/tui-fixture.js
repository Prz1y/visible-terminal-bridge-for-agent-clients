// A deterministic full-screen program used by the PTY integration smoke test.
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdout.write('\x1b[?1049h\x1b[2J\x1b[H\x1b[32mBRIDGE_TUI_READY\x1b[0m\r\n');
process.stdout.write('\x1b[6n');
process.stdin.on('data', data => {
  if (data.includes('\x1b[D') || data.includes('\x1bOD')) process.stdout.write('BRIDGE_TUI_LEFT\r\n');
  if (data.includes('\t')) process.stdout.write('BRIDGE_TUI_TAB\r\n');
  if (data === '\x1b') process.stdout.write('BRIDGE_TUI_ESC\r\n');
  if (/\x1b\[\d+;\d+R/.test(data)) process.stdout.write('BRIDGE_TUI_REPLY\r\n');
  if (data.includes('\x03')) {
    process.stdout.write('\x1b[?1049l');
    process.stdin.setRawMode(false);
    process.stdin.pause();
    process.exit(0);
  }
});
process.stdin.resume();
