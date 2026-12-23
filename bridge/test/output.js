import assert from 'node:assert/strict';
import { createCrlfEncoder } from '../src/crlf-export.js';
import { capacityBytes, OutputBuffer } from '../src/output.js';
import { contract } from '../src/protocol.js';

const log = new OutputBuffer();
assert.equal(capacityBytes, 16777216);
assert.deepEqual(log.read({}), { capacityBytes, first: 0, start: 0, next: 0, end: 0, gap: false, more: false, text: '' });
const head = 'a'.repeat(capacityBytes - 2);
log.append(head);
const edge = '🙂界\u0301\r\n';
log.append(edge);
const meta = log.read({ limit: 0 });
assert.equal(meta.text, '');
assert.ok(meta.more && meta.gap);
assert.equal(meta.end - meta.first, capacityBytes);
let after = head.length;
let reconstructed = '';
for (let i = 0; i < 5; i++) {
  const page = log.read({ after, limit: 4 });
  assert.equal(page.start, after);
  assert.ok(!page.gap && page.next > after);
  assert.equal(Buffer.byteLength(page.text), page.next - after);
  reconstructed += page.text;
  after = page.next;
  if (!page.more) break;
}
assert.equal(reconstructed, edge);
assert.throws(() => log.read({ after: head.length + 1 }), { code: 'INVALID_CURSOR' });
assert.throws(() => log.read({ after: after + 1 }), { code: 'INVALID_CURSOR' });
log.append('界'.repeat(Math.ceil(capacityBytes / 3)));
const clipped = log.read({ after });
assert.ok(clipped.gap && clipped.first > after);
assert.equal(clipped.text, '界'.repeat(Math.floor(4096 / 3)));
assert.equal(clipped.end - clipped.first, capacityBytes - 1);
log.clear();
log.append('PUBLIC');
const restarted = log.read({ after: clipped.end });
assert.ok(restarted.gap && restarted.text === 'PUBLIC');
const session = '00000000-0000-4000-8000-000000000001';
for (const limit of [-1, 1, 2, 3, 262145]) assert.ok(!contract.output.params.safeParse({ session, limit }).success);
console.log('PASS 16 MiB wrap, UTF-8 boundaries, oversized writes, invalid cursors and privacy gaps');

// Exercise every pair of page boundaries, including an empty follow poll
// after a CR and an empty final page after an unterminated line.
for (const [input, expected] of [
  ['A\r\r\nB\r\n', 'A\r\nB\r\n'],
  ['\n\n界🙂\r\r\n', '\r\n\r\n界🙂\r\n'],
  ['\x1b[2K\r10%\r\r20%\r', '\x1b[2K\r10%\r\r20%\r'],
  ['\r\r\r\nend\r\r', '\r\r\nend\r\r'],
  ['', ''],
]) {
  const bytes = Buffer.from(input);
  for (let i = 0; i <= bytes.length; i++) {
    for (let j = i; j <= bytes.length; j++) {
      const encode = createCrlfEncoder();
      const output = Buffer.concat([
        encode(bytes.subarray(0, i)), encode(Buffer.alloc(0)),
        encode(bytes.subarray(i, j)), encode(bytes.subarray(j), true),
      ]);
      assert.deepEqual(output, Buffer.from(expected));
    }
  }
  assert.deepEqual(bytes, Buffer.from(input));
}
console.log('PASS optional CRLF export across page splits, idle polls, controls, UTF-8 and trailing CRs');
