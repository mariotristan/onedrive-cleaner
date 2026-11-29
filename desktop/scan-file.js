const fs = require("node:fs/promises");
const scanLimit = 128 * 1024 * 1024;

async function writeJson(filePath, data) {
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf8");
}

async function writeScan(filePath, data) {
  const contents = JSON.stringify(data, null, 2);
  if (Buffer.byteLength(contents, "utf8") > scanLimit) throw new Error("Saved scan is larger than 128 MiB.");
  await fs.writeFile(filePath, contents, "utf8");
}

async function readScan(filePath) {
  const stat = await fs.stat(filePath);
  if (stat.size > scanLimit) throw new Error("Saved scan is larger than 128 MiB.");
  const contents = await fs.readFile(filePath, "utf8");
  if (Buffer.byteLength(contents, "utf8") > scanLimit) throw new Error("Saved scan is larger than 128 MiB.");
  try {
    return JSON.parse(contents);
  } catch {
    throw new Error("Saved scan is not valid JSON.");
  }
}

module.exports = { writeJson, writeScan, readScan };
