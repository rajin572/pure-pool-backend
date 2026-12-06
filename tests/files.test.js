import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesFileType } from '../src/utils/files.js';

test('upload signatures reject executable/text content with an image MIME', () => {
  assert.equal(matchesFileType(Buffer.from('<script>alert(1)</script>'), 'image/jpeg'), false);
  assert.equal(matchesFileType(Buffer.from('MZ executable'), 'application/pdf'), false);
  assert.equal(matchesFileType(Buffer.alloc(0), 'image/png'), false);
});
test('supported upload file headers are recognized', () => {
  for (const [buffer, mime] of [
    [Buffer.from([255, 216, 255]), 'image/jpeg'],
    [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), 'image/png'],
    [Buffer.from('RIFF0000WEBP'), 'image/webp'],
    [Buffer.from('%PDF-1.7'), 'application/pdf'],
  ])
    assert.equal(matchesFileType(buffer, mime), true);
});
