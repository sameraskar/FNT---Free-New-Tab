import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

function icon(size) {
  const px = Buffer.alloc(size * size * 4);
  const r = size * 0.24;
  const cx = size / 2, cy = size / 2;
  const dot = size * 0.055;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      // rounded square mask
      const dx = Math.max(Math.abs(x - cx) - (size / 2 - r), 0);
      const dy = Math.max(Math.abs(y - cy) - (size / 2 - r), 0);
      const inside = Math.hypot(dx, dy) <= r;
      if (!inside) { px[i + 3] = 0; continue; }
      // gradient background #4F8DF7 -> #2f5fb3
      const t = y / size;
      px[i] = Math.round(79 * (1 - t) + 47 * t);
      px[i + 1] = Math.round(141 * (1 - t) + 95 * t);
      px[i + 2] = Math.round(247 * (1 - t) + 179 * t);
      px[i + 3] = 255;
      // 2x2 dot grid in white
      const off = size * 0.17;
      for (const [gx, gy] of [[-off, -off], [off, -off], [-off, off], [off, off]]) {
        if (Math.hypot(x - (cx + gx), y - (cy + gy)) <= dot) {
          px[i] = 255; px[i + 1] = 255; px[i + 2] = 255;
        }
      }
    }
  }
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync('assets/icons', { recursive: true });
for (const size of [16, 32, 48, 128]) {
  writeFileSync(`assets/icons/icon-${size}.png`, icon(size));
}
console.log('icons written');
