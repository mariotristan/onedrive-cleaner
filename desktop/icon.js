const { deflateSync } = require("node:zlib");

function chunk(type, data) {
  const content = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of content) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  content.copy(result, 4);
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}

function createIcon(size = 256) {
  const pixels = Buffer.alloc(size * (size * 4 + 1));
  const edge = 256 / size;
  const coverage = (distance) => Math.max(0, Math.min(1, 0.5 - distance / edge));
  const box = (x, y, halfWidth, halfHeight, radius = 0) => {
    const dx = Math.abs(x) - halfWidth + radius;
    const dy = Math.abs(y) - halfHeight + radius;
    return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
  };
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const offset = row * (size * 4 + 1) + 1 + column * 4;
      const x = (column + 0.5) * 256 / size;
      const y = (row + 0.5) * 256 / size;
      const dx = x - 128;
      const dy = y - 128;
      const distance = Math.hypot(dx, dy);
      const outer = box(dx, dy, 122, 122, 48);
      const glow = Math.exp(-Math.pow(distance / 73, 2));
      const color = [5 + glow * 5, 17 + glow * 22, 27 + glow * 30];
      const blend = (tint, opacity) => {
        for (let channel = 0; channel < 3; channel++) color[channel] += (tint[channel] - color[channel]) * opacity;
      };
      blend([34, 215, 235], coverage(Math.abs(outer + 1.5) - 1.5) * 0.9);
      blend([17, 127, 150], coverage(Math.abs(distance - 87) - 0.8) * 0.55);
      const angle = Math.atan2(dy, dx);
      if (angle > -2.7 && angle < 0.35) {
        blend([42, 211, 235], coverage(Math.abs(distance - 70) - 1.4) * 0.78);
      }
      const cloud = Math.min(
        Math.hypot(x - 89, y - 132) - 24,
        Math.hypot(x - 119, y - 113) - 32,
        Math.hypot(x - 154, y - 128) - 26,
        box(x - 122, y - 141, 35, 15, 2),
      );
      blend([52, 213, 232], coverage(Math.abs(cloud) - 1.8) * 0.9);
      const core = Math.hypot(x - 127, y - 135);
      blend([8, 177, 205], Math.exp(-Math.pow(core / 22, 2)) * 0.65);
      blend([47, 221, 240], Math.exp(-Math.pow(core / 12, 4)) * 0.95);
      blend([222, 255, 255], Math.exp(-Math.pow(core / 6, 2)) * 0.95);
      for (let channel = 0; channel < 3; channel++) pixels[offset + channel] = Math.round(color[channel]);
      pixels[offset + 3] = Math.round(coverage(outer) * 255);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

module.exports = { createIcon };
