// Lists a personal OneDrive's files and folders by size without changing them.
const fs = require("node:fs/promises");
const { parseArgs } = require("node:util");
const { posix: path } = require("node:path");
const readline = require("node:readline/promises");
const { setTimeout: delay } = require("node:timers/promises");

const authority = "https://login.microsoftonline.com/consumers/oauth2/v2.0";
const graph = "https://graph.microsoft.com/v1.0";
const readScope = "Files.Read offline_access";
const cleanScope = "Files.ReadWrite offline_access";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const videoExtensions = new Set([
  ".3g2", ".3gp", ".asf", ".avi", ".divx", ".flv", ".m2ts", ".m4v",
  ".mkv", ".mov", ".mp4", ".mpeg", ".mpg", ".mts", ".mxf", ".ogv",
  ".ts", ".vob", ".webm", ".wmv",
]);

function isVideo(item) {
  if (item.remoteItem != null || item.folder != null || item.package != null || item.file == null) return false;
  return item.video != null ||
    (typeof item.file.mimeType === "string" && /^video\//i.test(item.file.mimeType)) ||
    videoExtensions.has(path.extname(item.name).toLowerCase());
}

function networkError(error, operation) {
  const causes = [error, error?.cause, ...(Array.isArray(error?.cause?.errors) ? error.cause.errors : [])];
  const code = causes.map((cause) => cause?.code).find((value) => typeof value === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(value));
  const timedOut = causes.some((cause) => cause?.name === "TimeoutError" || cause?.code === "UND_ERR_CONNECT_TIMEOUT");
  const detail = timedOut ? "Request timed out" : "Network request failed";
  return new Error(`${operation}: ${detail}${code ? ` (${code})` : ""}. Check your internet connection, DNS, proxy, firewall, and certificate settings, then retry.`, { cause: error });
}

async function readJson(response, operation, signal) {
  try {
    return await response.json();
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof SyntaxError) {
      throw new Error(`${operation}: Microsoft returned an invalid response. Try again.`, { cause: error });
    }
    throw networkError(error, operation);
  }
}

async function postForm(url, data, signal) {
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      body: new URLSearchParams(data),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
      redirect: "error",
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw networkError(error, "Microsoft sign-in");
  }
  const result = await readJson(response, "Microsoft sign-in", signal);
  if (!response.ok && !result.error) {
    throw new Error(`Microsoft sign-in failed (HTTP ${response.status}).`);
  }
  return result;
}

class GraphClient {
  constructor(clientId, cleanMode = false, onSignIn = (message) => console.log(message)) {
    this.clientId = clientId;
    this.scope = cleanMode ? cleanScope : readScope;
    this.onSignIn = onSignIn;
    this.refreshToken = null;
    this.expiresAt = 0;
  }

  setTokens(result) {
    if (!result.access_token) {
      throw new Error(result.error_description || result.error || "Sign-in failed.");
    }
    this.accessToken = result.access_token;
    this.refreshToken = result.refresh_token || this.refreshToken;
    this.expiresAt = Date.now() + (Number(result.expires_in || 3600) - 60) * 1000;
  }

  async signIn(signal) {
    const requestedAt = Date.now();
    const flow = await postForm(`${authority}/devicecode`, {
      client_id: this.clientId,
      scope: this.scope,
    }, signal);
    if (!flow.device_code) {
      throw new Error(flow.error_description || flow.error || "Could not start sign-in.");
    }
    if (signal) signal.throwIfAborted();
    const deadline = requestedAt + Number(flow.expires_in) * 1000;
    this.onSignIn(flow.message, { verificationUri: flow.verification_uri, userCode: flow.user_code, expiresAt: deadline });
    let interval = Number(flow.interval || 5);
    while (Date.now() < deadline) {
      if (signal) await delay(interval * 1000, undefined, { signal });
      else await sleep(interval * 1000);
      if (Date.now() >= deadline) break;
      const result = await postForm(`${authority}/token`, {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: this.clientId,
        device_code: flow.device_code,
      }, signal);
      if (signal) signal.throwIfAborted();
      if (result.error === "authorization_pending") continue;
      if (result.error === "slow_down") {
        interval += 5;
        continue;
      }
      if (result.error === "expired_token") break;
      this.setTokens(result);
      return;
    }
    throw new Error("Sign-in code expired. Run the script again.");
  }

  async refresh(signal) {
    if (!this.refreshToken) {
      throw new Error("Session expired without a refresh token. Run the script again.");
    }
    this.setTokens(await postForm(`${authority}/token`, {
      grant_type: "refresh_token",
      client_id: this.clientId,
      refresh_token: this.refreshToken,
      scope: this.scope,
    }, signal));
  }

  async request(url, method = "GET", signal, ifMatch, { captureLocation = false } = {}) {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.host !== "graph.microsoft.com") {
      throw new Error("Refusing to send credentials to an unexpected API URL.");
    }
    signal?.throwIfAborted();
    if (Date.now() >= this.expiresAt) await this.refresh(signal);
    let refreshed = false;
    let attempts = 0;
    while (true) {
      signal?.throwIfAborted();
      let response;
      try {
        response = await fetch(url, {
          method,
          headers: { Authorization: `Bearer ${this.accessToken}`, ...(ifMatch ? { "If-Match": ifMatch } : {}) },
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000),
          redirect: captureLocation ? "manual" : "error",
        });
      } catch (error) {
        if (signal?.aborted) signal.throwIfAborted();
        throw networkError(error, `Microsoft Graph ${method}`);
      }
      signal?.throwIfAborted();
      if (captureLocation && response.status === 302) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        return location;
      }
      if (response.ok) return method === "GET" ? await readJson(response, `Microsoft Graph ${method}`, signal) : undefined;
      if (response.status === 401 && !refreshed) {
        await this.refresh(signal);
        refreshed = true;
        continue;
      }
      if (method === "GET" && (response.status === 429 || response.status === 503) && attempts < 5) {
        attempts += 1;
        const retryAfter = response.headers.get("retry-after");
        const retrySeconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : 2 ** attempts;
        if (signal) await delay(Math.min(retrySeconds, 120) * 1000, undefined, { signal });
        else await sleep(Math.min(retrySeconds, 120) * 1000);
        continue;
      }
      const guidance = response.status === 401
        ? "Reconnect your account and retry."
        : response.status === 403
          ? "Check account permissions and consent, then retry."
          : "Try again; if the issue persists, check Microsoft service status.";
      const error = new Error(`Microsoft Graph ${method} failed (HTTP ${response.status}). ${guidance}`);
      error.status = response.status;
      throw error;
    }
  }

  async get(url, signal) {
    return this.request(url, "GET", signal);
  }

  async getDownloadUrl(id, signal) {
    const url = await this.request(
      `${graph}/me/drive/items/${encodeURIComponent(id)}/content`,
      "GET",
      signal,
      undefined,
      { captureLocation: true },
    );
    if (typeof url !== "string" || !url) throw new Error("Microsoft Graph did not return a file download address.");
    return url;
  }

  async delete(id, ifMatch) {
    await this.request(`${graph}/me/drive/items/${encodeURIComponent(id)}`, "DELETE", undefined, ifMatch);
  }
}

function createScanProgress(print = console.error, now = Date.now) {
  let lastUpdate = 0;
  return (state, phase) => {
    const time = now();
    if (phase === "update" && time - lastUpdate < 2000) return;
    lastUpdate = time;
    const label = phase === "start" ? "Scan started" : phase === "complete" ? "Scan complete" : "Scanning";
    print(`${label}: ${state.items} items, ${state.videos} videos found; ${state.completedFolders} folders completed, ${state.pendingFolders} queued.`);
  };
}

async function scan(client, progress = createScanProgress(), signal) {
  const rows = [];
  const folders = [{ id: "root", path: "" }];
  const state = { items: 0, videos: 0, completedFolders: 0, pendingFolders: 1 };
  signal?.throwIfAborted();
  progress({ ...state }, "start");
  while (folders.length) {
    signal?.throwIfAborted();
    const folder = folders.pop();
    state.pendingFolders = folders.length;
    const endpoint = folder.id === "root" ? "root" : `items/${encodeURIComponent(folder.id)}`;
    let url = `${graph}/me/drive/${endpoint}/children?$select=id,name,size,folder,file,video,package,remoteItem,webUrl,eTag,lastModifiedDateTime,parentReference&$top=200`;
    while (url) {
      signal?.throwIfAborted();
      const page = await client.get(url, signal);
      signal?.throwIfAborted();
      if (!Array.isArray(page.value)) throw new Error("Invalid folder listing from Microsoft Graph.");
      for (const item of page.value) {
        signal?.throwIfAborted();
        if (typeof item.id !== "string" || !item.id || typeof item.name !== "string") {
          throw new Error("Invalid item ID or name in Microsoft Graph listing.");
        }
        const path = `${folder.path}/${item.name}`;
        let type = "File";
        if (item.remoteItem != null) {
          type = "Shortcut";
        } else if (item.folder != null || item.package != null) {
          type = item.folder != null ? "Folder" : "Package";
          folders.push({ id: item.id, path });
        }
        if (!Number.isSafeInteger(item.size) || item.size < 0) {
          throw new Error(`Missing or invalid size for ${path}.`);
        }
        const video = isVideo(item);
        const sha1 = item.file?.hashes?.sha1Hash;
        rows.push({
          id: item.id,
          parentId: folder.id,
          type,
          path,
          bytes: item.size,
          url: item.webUrl || "",
          isVideo: video,
          eTag: typeof item.eTag === "string" ? item.eTag : null,
          modifiedAt: typeof item.lastModifiedDateTime === "string" ? item.lastModifiedDateTime : null,
          parentRefId: typeof item.parentReference?.id === "string" ? item.parentReference.id : null,
          ...(type === "File" && typeof sha1 === "string" && /^[0-9a-f]{40}$/i.test(sha1) ? { sha1: sha1.toLowerCase() } : {}),
        });
        state.items += 1;
        if (video) state.videos += 1;
      }
      url = page["@odata.nextLink"];
      state.pendingFolders = folders.length;
      if (!url) state.completedFolders += 1;
      progress({ ...state }, "update");
    }
  }
  signal?.throwIfAborted();
  progress({ ...state }, "complete");
  return rows.sort((a, b) => b.bytes - a.bytes);
}

function csvCell(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function sortRows(rows, sortBy) {
  if (sortBy !== "size" && sortBy !== "type") {
    throw new Error("--sort must be size or type.");
  }
  if (sortBy === "size") return [...rows].sort((a, b) => b.bytes - a.bytes);

  function key(row) {
    if (row.type === "File") {
      const extension = path.extname(path.basename(row.path)).toLowerCase();
      return extension && extension !== "." ? [0, extension] : [1, ""];
    }
    return [{ Folder: 2, Package: 3, Shortcut: 4 }[row.type], ""];
  }
  return [...rows].sort((a, b) => {
    const [groupA, extensionA] = key(a);
    const [groupB, extensionB] = key(b);
    return groupA - groupB || (extensionA < extensionB ? -1 : extensionA > extensionB ? 1 : 0) || b.bytes - a.bytes;
  });
}

function formatRow(row) {
  let size = row.bytes;
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const display = unit ? `${size.toFixed(2)} ${units[unit]} (${row.bytes} bytes)` : `${row.bytes} bytes`;
  return `${display.padStart(24)}  ${row.type.padEnd(8)} ${JSON.stringify(row.path)}`;
}

function showRows(rows, sortBy, top, print = console.log) {
  const label = sortBy === "size" ? "Largest" : "First";
  print(`\n${label} ${Math.min(top, rows.length)} of ${rows.length} items (sorted by ${sortBy}; folder sizes include their contents):`);
  for (const row of rows.slice(0, top)) print(formatRow(row));
}

async function writeReport(output, rows) {
  const csv = [
    ["Type", "Path", "Bytes", "URL"],
    ...rows.map((row) => [row.type, row.path, row.bytes, row.url]),
  ].map((row) => row.map(csvCell).join(",")).join("\r\n");
  await fs.writeFile(output, `\ufeff${csv}\r\n`, "utf8");
}

function parseSelection(input, count) {
  if (!input.trim()) return [];
  const parts = input.split(",");
  if (parts.some((part) => !/^\s*[1-9]\d*\s*$/.test(part))) {
    throw new Error("Enter comma-separated item numbers, or press Enter to cancel.");
  }
  const numbers = parts.map((part) => Number(part.trim()));
  if (numbers.some((number) => !Number.isSafeInteger(number) || number > count)) {
    throw new Error(`Item numbers must be between 1 and ${count}.`);
  }
  if (new Set(numbers).size !== numbers.length) throw new Error("Do not select an item more than once.");
  return numbers.map((number) => number - 1);
}

async function clean(client, rows, ask, print = console.log, videoMode = false) {
  if (!rows.length) {
    print("No items to delete.");
    return;
  }
  print("\nItems available for deletion:");
  rows.forEach((row, index) => print(`${index + 1}. ${formatRow(row)}`));

  let selected;
  while (true) {
    const input = await ask(videoMode
      ? "\nEnter item numbers separated by commas, all to select all videos, or Enter to cancel: "
      : "\nEnter item numbers separated by commas (Enter to cancel): ");
    try {
      selected = videoMode && input.trim().toLowerCase() === "all"
        ? [...rows]
        : parseSelection(input, rows.length).map((index) => rows[index]);
      break;
    } catch (error) {
      print(error.message);
    }
  }
  if (!selected.length) {
    print("Cancelled. Nothing was deleted.");
    return;
  }

  const selectedIds = new Set(selected.map((row) => row.id));
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const row of selected) {
    let parentId = row.parentId;
    while (byId.has(parentId)) {
      if (selectedIds.has(parentId)) {
        print("A selected item is inside another selected item. Select the parent or its contents, not both.");
        return;
      }
      parentId = byId.get(parentId).parentId;
    }
  }

  print("\nYou selected:");
  selected.forEach((row) => print(`  ${formatRow(row)}`));
  print(`Selected ${selected.length} item(s), ${selected.reduce((sum, row) => sum + BigInt(row.bytes), 0n)} bytes total.`);
  print("Items are moved to the OneDrive recycle bin; retention and recovery depend on OneDrive settings.");
  if (!videoMode) print("Deleting a folder or package also deletes its contents.");
  if ((await ask('Type DELETE to confirm, or press Enter to cancel: ')) !== "DELETE") {
    print("Cancelled. Nothing was deleted.");
    return;
  }

  let deleted = 0;
  for (const row of selected) {
    print(`Deleting ${deleted + 1} of ${selected.length}: ${JSON.stringify(row.path)}`);
    try {
      await client.delete(row.id);
    } catch (error) {
      throw new Error(
        `Deletion stopped after ${deleted} successful deletion(s). Could not delete ${row.path}; its state may be uncertain: ${error.message}`,
      );
    }
    deleted += 1;
    print(`Deleted ${deleted} of ${selected.length}: ${formatRow(row)}`);
  }
  print(`Deleted ${deleted} item(s).`);
}

async function browse(client, rows, { ask, save, top, cleanMode, videoMode = false, print = console.log }) {
  while (true) {
    const prompt = cleanMode
      ? "\nEnter size or type to sort, delete to select items, or Enter to finish: "
      : "\nEnter size or type to sort, or Enter to finish: ";
    const command = (await ask(prompt)).trim().toLowerCase();
    if (!command) return;
    if (command === "size" || command === "type") {
      const sorted = sortRows(rows, command);
      await save(sorted);
      rows = sorted;
      showRows(rows, command, top, print);
      print("CSV updated to match this order.");
    } else if (command === "delete" && cleanMode) {
      await clean(client, rows, ask, print, videoMode);
      return;
    } else {
      print(cleanMode ? "Enter size, type, delete, or press Enter." : "Enter size, type, or press Enter.");
    }
  }
}

async function main(args) {
  const { values } = parseArgs({
    args,
    options: {
      "client-id": { type: "string" },
      output: { type: "string", default: "onedrive-sizes.csv" },
      top: { type: "string", default: "30" },
      sort: { type: "string", default: "size" },
      clean: { type: "boolean", default: false },
      videos: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log("Usage: node onedrive-sizes.js --client-id YOUR-CLIENT-ID [--top N] [--output FILE] [--sort size|type] [--videos] [--clean]");
    return;
  }
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(values["client-id"] || "")) {
    throw new Error("Provide your app's client ID: --client-id YOUR-CLIENT-ID");
  }
  if (!/^\d+$/.test(values.top) || !Number.isSafeInteger(Number(values.top))) {
    throw new Error("--top must be a non-negative integer.");
  }
  if (values.sort !== "size" && values.sort !== "type") {
    throw new Error("--sort must be size or type.");
  }
  if (values.clean && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error("--clean requires an interactive terminal.");
  }

  const client = new GraphClient(values["client-id"], values.clean);
  await client.signIn();
  const scanned = await scan(client);
  const rows = sortRows(values.videos ? scanned.filter((row) => row.isVideo) : scanned, values.sort);
  await writeReport(values.output, rows);
  showRows(rows, values.sort, Number(values.top));
  console.log(`\nSaved ${rows.length} items to ${values.output}`);
  if (values.videos) {
    console.log(`Found ${rows.length} videos, ${rows.reduce((sum, row) => sum + BigInt(row.bytes), 0n)} bytes total.`);
    console.log("Video detection uses OneDrive metadata and known filename extensions; unrecognized videos may be missed.");
  }
  console.log("Shortcut contents are not followed.");

  if (process.stdin.isTTY && process.stdout.isTTY) {
    const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      await browse(client, rows, {
        ask: (prompt) => terminal.question(prompt),
        save: (sorted) => writeReport(values.output, sorted),
        top: Number(values.top),
        cleanMode: values.clean,
        videoMode: values.videos,
      });
    } finally {
      terminal.close();
    }
  }
  if (!values.clean) {
    console.log("Nothing was deleted or modified in OneDrive.");
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { GraphClient, scan, createScanProgress, isVideo, csvCell, sortRows, parseSelection, clean, browse, writeReport, main };
