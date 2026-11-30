const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

function protectionPath(directory, driveId) {
  if (typeof driveId !== "string" || !driveId) throw new Error("Missing OneDrive identity.");
  return path.join(directory, `protected-${createHash("sha256").update(driveId).digest("hex")}.json`);
}

function validateFolders(folders) {
  if (!Array.isArray(folders) || folders.length > 2000) throw new Error("Invalid protected folders.");
  const ids = new Set();
  return folders.map((folder) => {
    if (!folder || typeof folder.id !== "string" || !folder.id || folder.id.length > 1024 || ids.has(folder.id) ||
        typeof folder.path !== "string" || !folder.path.startsWith("/") || folder.path.length > 4096) {
      throw new Error("Invalid protected folders.");
    }
    ids.add(folder.id);
    return { id: folder.id, path: folder.path };
  });
}

async function loadProtection(directory, driveId) {
  let text;
  try { text = await fs.readFile(protectionPath(directory, driveId), "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return validateFolders(JSON.parse(text));
}

async function saveProtection(directory, driveId, folders) {
  const target = protectionPath(directory, driveId);
  const value = JSON.stringify(validateFolders(folders));
  await fs.mkdir(directory, { recursive: true });
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, value, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await fs.rename(temp, target);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

module.exports = { loadProtection, saveProtection };
