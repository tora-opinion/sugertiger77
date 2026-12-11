import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const assetsDir = join(scriptDir, '..', 'assets');

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([name, data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function isGlyphPixel(x, y, scale) {
  const centerX = 8 * scale;
  const head = (x - centerX) ** 2 + (y - 5 * scale) ** 2 <= (3 * scale) ** 2
    && (x - centerX) ** 2 + (y - 5 * scale) ** 2 >= (1.5 * scale) ** 2;
  const body = x >= 3 * scale && x < 13 * scale && y >= 7 * scale && y < 14 * scale;
  const keyhole = x >= 7 * scale && x < 9 * scale && y >= 9 * scale && y < 12 * scale;
  return (head || body) && !keyhole;
}

function createPng(size, template) {
  const scale = size / 16;
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * (size * 4 + 1);
    rows[rowOffset] = 0;
    for (let x = 0; x < size; x += 1) {
      const index = rowOffset + 1 + x * 4;
      const glyph = isGlyphPixel(x, y, scale);
      if (!glyph) continue;
      rows[index] = template ? 0 : 38;
      rows[index + 1] = template ? 0 : 108;
      rows[index + 2] = template ? 0 : 169;
      rows[index + 3] = 255;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

await mkdir(assetsDir, { recursive: true });
await Promise.all([
  writeFile(join(assetsDir, 'r2vault.png'), createPng(16, false)),
  writeFile(join(assetsDir, 'r2vault@2x.png'), createPng(32, false)),
  writeFile(join(assetsDir, 'r2vaultTemplate.png'), createPng(16, true)),
  writeFile(join(assetsDir, 'r2vaultTemplate@2x.png'), createPng(32, true)),
]);
