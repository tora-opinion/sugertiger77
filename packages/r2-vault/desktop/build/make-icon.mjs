import { writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const outputDir = dirname(fileURLToPath(import.meta.url));
const crcTable = new Uint32Array(256);
for (let n = 0; n < crcTable.length; n += 1) {
  let value = n;
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  crcTable[n] = value >>> 0;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  name.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([name, data])), 8 + data.length);
  return chunk;
}

function insideRoundedSquare(x, y, size, inset, radius) {
  const left = inset;
  const top = inset;
  const right = size - inset - 1;
  const bottom = size - inset - 1;
  const cx = Math.max(left + radius, Math.min(x, right - radius));
  const cy = Math.max(top + radius, Math.min(y, bottom - radius));
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

function pixelColor(x, y, size) {
  const scale = size / 1024;
  const cx = size / 2;
  const cy = size / 2;
  const px = x + 0.5;
  const py = y + 0.5;
  const radius = Math.hypot(px - cx, py - cy);

  if (!insideRoundedSquare(x, y, size, 12 * scale, 176 * scale)) return [0, 0, 0, 0];

  let color = [15, 23, 42, 255];
  if (radius <= 302 * scale) color = [30, 41, 59, 255];
  if (radius <= 274 * scale && radius >= 250 * scale) color = [96, 165, 250, 255];
  if (radius < 250 * scale) color = [30, 41, 59, 255];
  if (radius <= 146 * scale && radius >= 116 * scale) color = [226, 232, 240, 255];
  if (radius < 116 * scale) color = [59, 130, 246, 255];

  const barHalfWidth = 20 * scale;
  if (
    px >= cx - barHalfWidth &&
    px <= cx + barHalfWidth &&
    py >= cy + 94 * scale &&
    py <= cy + 218 * scale
  ) {
    color = [226, 232, 240, 255];
  }
  if (Math.hypot(px - cx, py - (cy + 96 * scale)) <= 31 * scale) color = [226, 232, 240, 255];

  return color;
}

function makePng(size) {
  const rows = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * (1 + size * 4);
    rows[rowOffset] = 0;
    for (let x = 0; x < size; x += 1) {
      const offset = rowOffset + 1 + x * 4;
      const rgba = pixelColor(x, y, size);
      rows[offset] = rgba[0];
      rows[offset + 1] = rgba[1];
      rows[offset + 2] = rgba[2];
      rows[offset + 3] = rgba[3];
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeIco(png) {
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header[6] = 0;
  header[7] = 0;
  header[8] = 0;
  header[9] = 0;
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(png.length, 14);
  header.writeUInt32LE(header.length, 18);
  return Buffer.concat([header, png]);
}

function makeIcns(entries) {
  const chunks = entries.map(([type, png]) => {
    const header = Buffer.alloc(8);
    header.write(type, 0, 4, 'ascii');
    header.writeUInt32BE(png.length + header.length, 4);
    return Buffer.concat([header, png]);
  });
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 4, 'ascii');
  header.writeUInt32BE(body.length + header.length, 4);
  return Buffer.concat([header, body]);
}

const png1024 = makePng(1024);
const png512 = makePng(512);
const png256 = makePng(256);

await Promise.all([
  writeFile(join(outputDir, 'icon.png'), png1024),
  writeFile(join(outputDir, 'icon.ico'), makeIco(png256)),
  writeFile(join(outputDir, 'icon.icns'), makeIcns([['ic08', png256], ['ic09', png512], ['ic10', png1024]])),
]);
