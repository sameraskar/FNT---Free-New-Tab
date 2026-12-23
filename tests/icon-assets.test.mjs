import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function readPngHeader(filePath) {
  const buf = readFileSync(filePath);
  const sig = buf.subarray(0, 8);
  assert.deepEqual(
    [...sig],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    `${filePath} has valid PNG signature`,
  );
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  return { width, height, bitDepth, colorType, bytes: buf.length };
}

test('assets/icon-source.png is 1600x1600 RGBA PNG', () => {
  const info = readPngHeader('assets/icon-source.png');
  assert.equal(info.width, 1600);
  assert.equal(info.height, 1600);
  assert.equal(info.colorType, 6, 'RGBA colour type');
});

test('exported extension icons exist at 16, 32, 48, 128 RGBA PNG', () => {
  for (const size of [16, 32, 48, 128]) {
    const info = readPngHeader(`assets/icons/icon-${size}.png`);
    assert.equal(info.width, size, `icon-${size}.png width`);
    assert.equal(info.height, size, `icon-${size}.png height`);
    assert.equal(info.colorType, 6, `icon-${size}.png RGBA colour type`);
    assert.ok(info.bytes > 0);
  }
});
