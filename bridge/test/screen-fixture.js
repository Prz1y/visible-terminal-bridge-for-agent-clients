import assert from 'node:assert/strict';

assert.ok(process.stdin.isTTY && process.stdout.isTTY);
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
const print = text => process.stdout.write(text);
print('\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l\x1b[?1;66;2004h');
print('\x1b[1;32m界Ae\u0301\x1b[0m SCREEN_READY\r\n\x1b[6n');
let replies = '';
process.stdin.on('data', data => {
  replies += data;
  if (/\x1b\[\d+;\d+R/.test(replies)) {
    replies = '';
    print('DEVICE_REPLY\r\n');
  }
  if (data.includes('f')) {
    print('\x1b[?1049l\x1b[?25h\x1b[2J\x1b[H');
    print(('0123456789'.repeat(6) + '\r\n').repeat(8192));
    print('FLOOD_END\r\n');
  }
  if (data.includes('q')) {
    print('SCREEN_BYE\r\n');
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }
});
