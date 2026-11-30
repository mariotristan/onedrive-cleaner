const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

function historyPath(directory, driveId) {
  if (typeof driveId !== "string" || !driveId) throw new Error("Missing OneDrive identity.");
  return path.join(directory, `history-${createHash("sha256").update(driveId).digest("hex")}.json`);
}

function validate(entries) {
  if (!Array.isArray(entries) || entries.length > 50) throw new Error("Invalid scan history.");
  return entries.map((entry) => {
    if (!entry || typeof entry.createdAt !== "string" || !Number.isFinite(Date.parse(entry.createdAt)) ||
        !Number.isSafeInteger(entry.fileCount) || entry.fileCount < 0 ||
        typeof entry.totalBytes !== "string" || !/^\d{1,32}$/.test(entry.totalBytes) ||
        !(entry.quotaUsed === null || (Number.isSafeInteger(entry.quotaUsed) && entry.quotaUsed >= 0))) {
      throw new Error("Invalid scan history.");
    }
    return { createdAt: entry.createdAt, fileCount: entry.fileCount, totalBytes: entry.totalBytes, quotaUsed: entry.quotaUsed };
  });
}

async function loadHistory(directory, driveId) {
  let text;
  try { text = await fs.readFile(historyPath(directory, driveId), "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return validate(JSON.parse(text));
}

async function recordHistory(directory, driveId, entry) {
  const target = historyPath(directory, driveId);
  const entries = validate([entry, ...await loadHistory(directory, driveId)].slice(0, 50));
  await fs.mkdir(directory, { recursive: true });
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(entries), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await fs.rename(temp, target);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function clearHistory(directory, driveId) {
  await fs.rm(historyPath(directory, driveId), { force: true });
}

module.exports = { loadHistory, recordHistory, clearHistory };
