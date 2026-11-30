const fs = require("node:fs/promises");
const path = require("node:path");

function validClientId(value) {
  return typeof value === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

async function loadClientId(directory) {
  let value;
  try {
    value = await fs.readFile(path.join(directory, "client-id.txt"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!validClientId(value)) throw new Error("The saved application ID is invalid.");
  return value;
}

async function saveClientId(directory, value) {
  if (!validClientId(value)) throw new Error("Enter a valid application (client) ID.");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "client-id.txt"), value, { encoding: "utf8", mode: 0o600 });
}

async function clearClientId(directory) {
  await fs.rm(path.join(directory, "client-id.txt"), { force: true });
}

module.exports = { loadClientId, saveClientId, clearClientId, validClientId };
