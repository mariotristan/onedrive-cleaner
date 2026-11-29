const fs = require("node:fs");
const path = require("node:path");
const { createIcon } = require("../desktop/icon");

const png = createIcon();
const png512 = createIcon(512);
const png1024 = createIcon(1024);
const header = Buffer.alloc(22);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(1, 4);
header.writeUInt16LE(1, 10);
header.writeUInt16LE(32, 12);
header.writeUInt32LE(png.length, 14);
header.writeUInt32LE(header.length, 18);
const directory = path.join(__dirname, "..", "build");
fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(path.join(directory, "icon.ico"), Buffer.concat([header, png]));
fs.writeFileSync(path.join(directory, "icon.png"), png512);
const entries = [["ic08", png], ["ic09", png512], ["ic10", png1024]].map(([type, image]) => {
  const entry = Buffer.alloc(8);
  entry.write(type, 0, "ascii");
  entry.writeUInt32BE(image.length + 8, 4);
  return Buffer.concat([entry, image]);
});
const icnsHeader = Buffer.alloc(8);
icnsHeader.write("icns", 0, "ascii");
icnsHeader.writeUInt32BE(8 + entries.reduce((sum, entry) => sum + entry.length, 0), 4);
fs.writeFileSync(path.join(directory, "icon.icns"), Buffer.concat([icnsHeader, ...entries]));
