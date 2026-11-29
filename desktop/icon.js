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
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const offset = row * (size * 4 + 1) + 1 + column * 4;
      const x = column * 256 / size;
      const y = row * 256 / size;
      const rounded = Math.hypot(Math.max(28 - x, 0, x - 227), Math.max(28 - y, 0, y - 227)) <= 28;
      let color = [30 + Math.floor(y / 32), 38 + Math.floor(y / 32), 50 + Math.floor(x / 32), rounded ? 255 : 0];
      const cloud = Math.hypot(x - 85, y - 132) < 30 || Math.hypot(x - 119, y - 109) < 40 ||
        Math.hypot(x - 159, y - 130) < 31 || (x > 80 && x < 164 && y > 126 && y < 159);
      if (cloud) color = [223, 231, 240, 255];
      if (Math.hypot(x - 180, y - 176) < 36) color = [63, 91, 112, 255];
      const check = (x >= 158 && x <= 175 && Math.abs(y - (x + 11)) < 5) ||
        (x >= 175 && x <= 203 && Math.abs(y - (361 - x)) < 5);
      if (check) color = [255, 255, 255, 255];
      for (let channel = 0; channel < 4; channel++) pixels[offset + channel] = color[channel];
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
