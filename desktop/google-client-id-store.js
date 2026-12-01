const fs = require("node:fs/promises");
const path = require("node:path");
const { validGoogleClientId } = require("./google-photos");

function googleClientIdFromEnvironment(environment = process.env) {
  const value = environment.GOOGLE_PHOTOS_CLIENT_ID;
  if (value === undefined) return null;
  if (typeof value !== "string") {
    throw new Error("GOOGLE_PHOTOS_CLIENT_ID must be a Google OAuth desktop client ID.");
  }
  const clientId = value.trim();
  if (!clientId) return null;
  if (!validGoogleClientId(clientId)) {
    throw new Error("GOOGLE_PHOTOS_CLIENT_ID must be a valid Google OAuth desktop client ID.");
  }
  return clientId;
}

async function loadGoogleClientId(directory) {
  let value;
  try {
    value = await fs.readFile(path.join(directory, "google-client-id.txt"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!validGoogleClientId(value)) throw new Error("The saved Google OAuth client ID is invalid.");
  return value;
}

async function saveGoogleClientId(directory, value) {
  if (!validGoogleClientId(value)) throw new Error("Enter a valid Google OAuth client ID.");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "google-client-id.txt"), value, { encoding: "utf8", mode: 0o600 });
}

async function clearGoogleClientId(directory) {
  await fs.rm(path.join(directory, "google-client-id.txt"), { force: true });
}

module.exports = { googleClientIdFromEnvironment, loadGoogleClientId, saveGoogleClientId, clearGoogleClientId };
