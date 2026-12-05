import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeBase64, decodeBase64 } from '../.test-build/data/base64.js';

test('base64 round-trips arbitrary bytes', () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255, 65, 66, 67]);
  const encoded = encodeBase64(bytes);
  assert.equal(typeof encoded, 'string');
  const decoded = decodeBase64(encoded);
  assert.deepEqual([...decoded], [...bytes]);
});

test('base64 round-trips a large payload (exercises the chunked path)', () => {
  const bytes = new Uint8Array(300_000);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
  const decoded = decodeBase64(encodeBase64(bytes));
  assert.equal(decoded.length, bytes.length);
  assert.deepEqual([...decoded], [...bytes]);
});

test('an empty payload round-trips to an empty array', () => {
  assert.deepEqual([...decodeBase64(encodeBase64(new Uint8Array(0)))], []);
});
