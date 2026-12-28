import { crc32, deflateSync } from "node:zlib";

// Encodes decoded PDF image data as PNG. Kinds follow pdf.js ImageKind:
// 1 is 1-bit grayscale with rows padded to whole bytes, 2 is RGB, and 3 is RGBA.
const FORMATS = {
  1: { colorType: 0, depth: 1, rowBytes: (width) => Math.ceil(width / 8) },
  2: { colorType: 2, depth: 8, rowBytes: (width) => width * 3 },
  3: { colorType: 6, depth: 8, rowBytes: (width) => width * 4 },
};

function chunk(type, data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([header, data, crc]);
}

export function encodePng({ width, height, kind, data }) {
  const format = FORMATS[kind];
  if (!format || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return null;
  const rowBytes = format.rowBytes(width);
  if (!data || data.length < rowBytes * height) return null;
  const raw = Buffer.alloc((rowBytes + 1) * height);
  const source = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  for (let row = 0; row < height; row++) source.copy(raw, row * (rowBytes + 1) + 1, row * rowBytes, (row + 1) * rowBytes);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = format.depth;
  header[9] = format.colorType;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
