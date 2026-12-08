const test = require("node:test");
const assert = require("node:assert/strict");
const { CleanerService } = require("./service");
const { GraphClient } = require("../onedrive-sizes");
const tls = require("node:tls");
const { enableSystemCertificates } = require("./system-ca");
const { createScanPowerGuard } = require("./scan-power");
const { writeJson, writeScan, readScan } = require("./scan-file");
const { loadClientId, saveClientId, clearClientId } = require("./client-id-store");
const {
  googleClientIdFromEnvironment, loadGoogleClientId, saveGoogleClientId, clearGoogleClientId,
} = require("./google-client-id-store");
const { loadProtection, saveProtection } = require("./protection-store");
const { loadHistory, recordHistory, clearHistory } = require("./history-store");
const { createPreviewStream } = require("./preview-stream");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

test("recycle-bin action confirms before opening only the OneDrive website", async () => {
  const { createRequire } = require("node:module");
  const vm = require("node:vm");
  const localRequire = createRequire(path.join(__dirname, "main.js"));
  const handlers = new Map();
  const opened = [];
  let prompt;
  let response = 0;
  let browserError = false;
  let service;
  class TestService extends CleanerService {
    constructor(options) { super(options); service = this; }
  }
  const electron = {
    app: { whenReady: () => ({ then() {} }), on() {} },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    protocol: { registerSchemesAsPrivileged() {} },
    powerSaveBlocker: {},
    dialog: { showMessageBox: async (_window, options) => { prompt = options; return { response }; } },
    shell: { openExternal: async (url) => {
      if (browserError) throw new Error("Browser failed");
      opened.push(url);
    } },
  };
  vm.runInNewContext(await fs.readFile(path.join(__dirname, "main.js"), "utf8"), {
    __dirname,
    require: (name) => name === "electron" ? electron : name === "./service" ? { CleanerService: TestService } :
      name === "./system-ca" ? { enableSystemCertificates() {} } : localRequire(name),
  });
  const open = handlers.get("open-recycle-bin");
  await assert.rejects(open(), /Connect your OneDrive account/);
  service.client = { get() { throw new Error("No Graph requests expected"); }, request() { throw new Error("No destructive requests expected"); } };
  assert.equal(await open(), false);
  assert.deepEqual(opened, []);
  assert.equal(prompt.defaultId, 0);
  assert.equal(prompt.cancelId, 0);
  assert.match(prompt.message, /permanently deletes all items.*cannot be undone/);
  assert.match(prompt.detail, /count and total size are unavailable/);
  response = 1;
  assert.equal(await open(), true);
  assert.deepEqual(opened, ["https://onedrive.live.com/?qt=recyclebin"]);
  browserError = true;
  await assert.rejects(open(), /Browser failed/);
  assert.equal(service.busy, false);
});

test("remembered app ID is validated, restored, updated and removed", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cleaner-id-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  const nextId = "ABCDEF01-2345-6789-ABCD-EF0123456789";
  assert.equal(await loadClientId(directory), null);
  await saveClientId(directory, id);
  assert.equal(await fs.readFile(path.join(directory, "client-id.txt"), "utf8"), id);
  assert.equal(await loadClientId(directory), id);
  await saveClientId(directory, nextId);
  assert.equal(await loadClientId(directory), nextId);
  await assert.rejects(saveClientId(directory, "not-an-id"), /valid application/);
  assert.equal(await loadClientId(directory), nextId);
  await clearClientId(directory);
  await clearClientId(directory);
  assert.equal(await loadClientId(directory), null);
  await fs.writeFile(path.join(directory, "client-id.txt"), "invalid");
  await assert.rejects(loadClientId(directory), /saved application ID is invalid/);
  const inaccessible = path.join(directory, "inaccessible");
  await fs.mkdir(path.join(inaccessible, "client-id.txt"), { recursive: true });
  await assert.rejects(loadClientId(inaccessible));
  await assert.rejects(saveClientId(inaccessible, id));
  await assert.rejects(clearClientId(inaccessible));
});

test("Google OAuth client ID can be remembered, validated and removed", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cleaner-google-id-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const id = "123456789-test.apps.googleusercontent.com";
  assert.equal(googleClientIdFromEnvironment({}), null);
  assert.equal(googleClientIdFromEnvironment({ GOOGLE_PHOTOS_CLIENT_ID: ` ${id} ` }), id);
  assert.throws(() => googleClientIdFromEnvironment({ GOOGLE_PHOTOS_CLIENT_ID: "not-an-id" }), /valid Google OAuth desktop client ID/);
  assert.equal(await loadGoogleClientId(directory), null);
  await saveGoogleClientId(directory, id);
  assert.equal(await loadGoogleClientId(directory), id);
  await assert.rejects(saveGoogleClientId(directory, "invalid"), /valid Google OAuth client ID/);
  await fs.writeFile(path.join(directory, "google-client-id.txt"), "invalid");
  await assert.rejects(loadGoogleClientId(directory), /saved Google OAuth client ID is invalid/);
  await clearGoogleClientId(directory);
  assert.equal(await loadGoogleClientId(directory), null);
});

test("Google OAuth callback progress is forwarded while token exchange is pending", async () => {
  const events = [];
  let capturedSecret;
  let finishAuthorization;
  const service = new CleanerService({
    emit: (type, data) => events.push({ type, data }),
    createPhotosClient: (_clientId, onAuthProgress, clientSecret) => {
      capturedSecret = clientSecret;
      return {
        authorize: async () => {
          onAuthProgress();
          await new Promise((resolve) => { finishAuthorization = resolve; });
        },
      };
    },
  });
  const connection = service.connectGooglePhotos("123456789-test.apps.googleusercontent.com", "  test-client-secret  ");
  await new Promise(setImmediate);
  assert.equal(capturedSecret, "test-client-secret");
  assert.deepEqual(events, [{ type: "google-photos-auth", data: { phase: "token-exchange" } }]);
  finishAuthorization();
  await connection;
});

test("scan and report files round-trip and invalid or oversized scans are rejected", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cleaner-scan-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const scanPath = path.join(directory, "scan.json");
  const reportPath = path.join(directory, "report.json");
  const snapshot = { version: 1, items: [{ id: "one", name: "video.mp4" }] };
  await writeScan(scanPath, snapshot);
  assert.deepEqual(await readScan(scanPath), snapshot);
  await writeJson(reportPath, { deleted: ["one"], failed: [], skipped: [] });
  assert.deepEqual(JSON.parse(await fs.readFile(reportPath, "utf8")), { deleted: ["one"], failed: [], skipped: [] });
  await fs.writeFile(scanPath, "{invalid");
  await assert.rejects(readScan(scanPath), /not valid JSON/);
  await fs.truncate(scanPath, 128 * 1024 * 1024 + 1);
  await assert.rejects(readScan(scanPath), /larger than 128 MiB/);
  await assert.rejects(readScan(path.join(directory, "missing.json")), { code: "ENOENT" });
});

const clientId = "00000000-0000-0000-0000-000000000000";
const items = [
  { id: "one", path: "/one.mp4", bytes: 42, type: "File", isVideo: true, eTag: '"one"', modifiedAt: "2020-01-01T00:00:00Z", parentRefId: "root-id" },
  { id: "two", path: "/two.mov", bytes: 99, type: "File", isVideo: true, eTag: '"two"', modifiedAt: "2020-01-01T00:00:00Z", parentRefId: "root-id" },
  { id: "other", path: "/photo.jpg", bytes: 1, type: "File", isVideo: false, eTag: '"other"', modifiedAt: null, parentRefId: "root-id" },
  { id: "folder", path: "/folder", bytes: 142, type: "Folder" },
  { id: "shortcut", path: "/shortcut.mp4", bytes: 142, type: "Shortcut" },
];

test("scan power guard releases blockers after success, failure, cancellation and shutdown", async () => {
  const active = new Set();
  const calls = [];
  let nextId = 0;
  const guard = createScanPowerGuard({
    start(type) {
      calls.push(["start", type]);
      const id = nextId++;
      active.add(id);
      return id;
    },
    stop(id) {
      assert.equal(active.delete(id), true);
      calls.push(["stop", id]);
    },
  });
  let finish;
  const pending = guard.run(() => new Promise((resolve) => { finish = resolve; }));
  assert.deepEqual([...active], [0]);
  assert.equal(calls[0][1], "prevent-app-suspension");
  finish("results");
  assert.equal(await pending, "results");
  assert.equal(active.size, 0);

  await assert.rejects(guard.run(() => { throw new Error("scan failed"); }), /scan failed/);
  await assert.rejects(guard.run(async () => { throw new Error("scan cancelled"); }), /scan cancelled/);
  assert.equal(active.size, 0);

  let finishAtShutdown;
  const interrupted = guard.run(() => new Promise((resolve) => { finishAtShutdown = resolve; }));
  assert.equal(active.size, 1);
  guard.stop();
  assert.equal(active.size, 0);
  finishAtShutdown();
  await interrupted;
  assert.deepEqual(calls.filter(([action]) => action === "stop").map(([, id]) => id), [0, 1, 2, 3]);
  await assert.rejects(guard.run(() => {}), /closing/);
});

test("desktop combines system and existing trusted certificates without disabling validation", () => {
  const originalGet = tls.getCACertificates;
  const originalSet = tls.setDefaultCACertificates;
  const requested = [];
  let applied;
  try {
    tls.getCACertificates = (type) => { requested.push(type); return type === "default" ? ["default-ca"] : ["system-ca"]; };
    tls.setDefaultCACertificates = (certificates) => { applied = certificates; };
    enableSystemCertificates();
    assert.deepEqual(requested, ["default", "system"]);
    assert.deepEqual(applied, ["default-ca", "system-ca"]);
  } finally {
    tls.getCACertificates = originalGet;
    tls.setDefaultCACertificates = originalSet;
  }
});

function fixture({ confirm = async () => true, deleteItem = async () => {}, getItem, downloadFile } = {}) {
  const events = [];
  const deleted = [];
  const service = new CleanerService({
    emit: (type, data) => events.push({ type, ...data }),
    confirm,
    downloadFile,
    createClient: (_id, onSignIn) => ({
      signIn: async () => onSignIn("Device code", { verificationUri: "https://www.microsoft.com/link", userCode: "CODE1", expiresAt: Date.now() + 30000 }),
      get: async (url) => {
        if (url.includes("/me/drive?")) return { id: "drive-one", quota: { used: 100, total: 1000 } };
        const id = decodeURIComponent(url.match(/\/items\/([^?]+)/)[1]);
        if (getItem) return getItem(id);
        const row = items.find((item) => item.id === id);
        return { id, name: row.path.split("/").pop(), size: row.bytes, file: {}, eTag: row.eTag, parentReference: { id: row.parentRefId }, webUrl: "https://onedrive.live.com/?id=test" };
      },
      delete: async (id, tag) => { await deleteItem(id, tag); deleted.push(id); },
    }),
    scanDrive: async (_client, progress) => {
      progress({ items: 3, videos: 2, completedFolders: 1, pendingFolders: 0 }, "complete");
      return items;
    },
  });
  return { service, events, deleted };
}

function mediaItem(id) {
  const row = items.find((item) => item.id === id);
  const mimeType = id === "other" ? "image/jpeg" : id === "one" ? "video/mp4" : "video/quicktime";
  return {
    id,
    name: row.path.split("/").pop(),
    size: row.bytes,
    file: { mimeType },
    eTag: row.eTag,
    parentReference: { id: row.parentRefId },
    "@microsoft.graph.downloadUrl": `https://example.files.1drv.com/${id}`,
  };
}

function mockPhotosClient({ failOnce = null } = {}) {
  const calls = { albums: [], uploads: [], creates: [] };
  const failed = new Set();
  return {
    calls,
    client: {
      createAlbum: async (title) => { calls.albums.push(title); return "album-one"; },
      uploadMedia: async (source, { size, mimeType, onProgress }) => {
        let received = 0;
        for await (const chunk of source) received += chunk.length;
        assert.equal(received, size);
        calls.uploads.push({ size, mimeType });
        onProgress({ bytesSent: received, totalBytes: size });
        return `token-${mimeType}-${calls.uploads.length}`;
      },
      createMediaItem: async (token, fileName, albumId) => {
        calls.creates.push({ token, fileName, albumId });
        if (failOnce && fileName === failOnce && !failed.has(fileName)) {
          failed.add(fileName);
          const error = new Error("Google Photos create failed (HTTP 429).");
          error.status = 429;
          throw error;
        }
        return { id: `google-${fileName}` };
      },
      disconnect() {},
    },
  };
}

function transferFixture(options = {}) {
  return fixture({
    getItem: mediaItem,
    downloadFile: async (url) => {
      const id = new URL(url).pathname.slice(1);
      const row = items.find((item) => item.id === id);
      return new Response(Buffer.alloc(row.bytes), {
        status: 200,
        headers: { "content-length": String(row.bytes) },
      });
    },
    ...options,
  });
}

test("Google Photos transfer uploads media to an app-created album without deleting the source", async () => {
  const { service, deleted } = transferFixture();
  await service.signIn(clientId);
  await service.scan();
  const photos = mockPhotosClient();
  service.photosClient = photos.client;
  const preview = service.previewTransfer(["one", "other"], { type: "album", title: " Trip " });
  assert.deepEqual(preview.destination, { type: "album", title: "Trip" });
  const report = await service.transfer(["one", "other"], { type: "album", title: "Trip" });
  assert.deepEqual(photos.calls.albums, ["Trip"]);
  assert.deepEqual(photos.calls.creates.map((item) => item.fileName), ["one.mp4", "photo.jpg"]);
  assert.deepEqual(report.uploaded.map((item) => item.verification), ["provider-accepted", "provider-accepted"]);
  assert.equal(report.uploaded[0].mediaItemId, "google-one.mp4");
  assert.equal(deleted.length, 0);
});

test("Google Photos transfer falls back to the validated Graph content redirect when the annotation is absent", async () => {
  const { service, events } = transferFixture({
    getItem: (id) => ({ ...mediaItem(id), "@microsoft.graph.downloadUrl": undefined }),
  });
  await service.signIn(clientId);
  await service.scan();
  const fallbackIds = [];
  service.client.getDownloadUrl = async (id) => {
    fallbackIds.push(id);
    return `https://example.files.1drv.com/${id}`;
  };
  const photos = mockPhotosClient();
  service.photosClient = photos.client;

  const report = await service.transfer(["one"], { type: "library" });

  assert.deepEqual(fallbackIds, ["one"]);
  assert.deepEqual(report.uploaded.map((item) => item.path), ["/one.mp4"]);
  assert.deepEqual(report.failed, []);
  assert.doesNotMatch(JSON.stringify(events), /files\.1drv\.com|private-token/);
});

test("Google Photos transfer accepts the exact Microsoft personal-content download host", async () => {
  const requested = [];
  const { service, events } = transferFixture({
    getItem: (id) => ({ ...mediaItem(id), "@microsoft.graph.downloadUrl": undefined }),
    downloadFile: async (url) => {
      requested.push(url);
      return new Response(Buffer.alloc(items[0].bytes), {
        status: 200, headers: { "content-length": String(items[0].bytes) },
      });
    },
  });
  await service.signIn(clientId);
  await service.scan();
  service.client.getDownloadUrl = async () => "https://my.microsoftpersonalcontent.com/one?sig=private-token";
  service.photosClient = mockPhotosClient().client;

  const report = await service.transfer(["one"], { type: "library" });

  assert.equal(new URL(requested[0]).hostname, "my.microsoftpersonalcontent.com");
  assert.deepEqual(report.uploaded.map((item) => item.path), ["/one.mp4"]);
  assert.deepEqual(report.failed, []);
  assert.doesNotMatch(JSON.stringify(events), /microsoftpersonalcontent|private-token/);
});

test("Google Photos transfer rejects an untrusted Graph content redirect", async () => {
  const { service } = transferFixture({
    getItem: (id) => ({ ...mediaItem(id), "@microsoft.graph.downloadUrl": undefined }),
  });
  await service.signIn(clientId);
  await service.scan();
  service.client.getDownloadUrl = async () => "https://my.microsoftpersonalcontent.com.attacker.test/file?sig=private-token";
  let downloadCalled = false;
  service.downloadFile = async () => {
    downloadCalled = true;
    return new Response(Buffer.alloc(0));
  };
  service.photosClient = mockPhotosClient().client;

  const report = await service.transfer(["one"], { type: "library" });

  assert.equal(downloadCalled, false);
  assert.match(report.failed[0].reason, /host: my\.microsoftpersonalcontent\.com\.attacker\.test/);
  assert.doesNotMatch(report.failed[0].reason, /https|file|sig|private-token/);
});

test("Google Photos retry attempts failed files without re-uploading completed items", async () => {
  const { service, deleted } = transferFixture();
  await service.signIn(clientId);
  await service.scan();
  const photos = mockPhotosClient({ failOnce: "two.mov" });
  service.photosClient = photos.client;
  let report = await service.transfer(["one", "two"], { type: "library" });
  assert.deepEqual(report.uploaded.map((item) => item.path), ["/one.mp4"]);
  assert.deepEqual(report.failed.map((item) => [item.path, item.retryable]), [["/two.mov", true]]);
  report = await service.retryTransfer();
  assert.deepEqual(report.uploaded.map((item) => item.path), ["/one.mp4", "/two.mov"]);
  assert.deepEqual(photos.calls.creates.map((item) => item.fileName), ["one.mp4", "two.mov", "two.mov"]);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(deleted, []);
});

test("Google Photos selection reports unsupported files and enforces provider size limits", async () => {
  const { service } = transferFixture();
  await service.signIn(clientId);
  await service.scan();
  service.photosClient = mockPhotosClient().client;
  service.videos.set("other", { ...service.videos.get("other"), path: "/notes.txt" });
  service.videos.set("large", {
    id: "large", path: "/large.jpg", bytes: 200 * 1024 * 1024 + 1,
    type: "File", eTag: '"large"', parentRefId: "root-id",
  });
  const preview = service.previewTransfer(["other", "large"], { type: "library" });
  assert.deepEqual(preview.files, []);
  assert.match(preview.skipped[0].reason, /does not support/);
  assert.match(preview.skipped[1].reason, /200 MB photo limit/);
  assert.throws(() => service.previewTransfer(["one"], { type: "album", title: "" }), /album title/);
});

test("local protection and aggregate history are isolated by drive and validate persisted data", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cleaner-private-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const folder = { id: "folder", path: "/Private" };
  await saveProtection(directory, "one", [folder]);
  assert.deepEqual(await loadProtection(directory, "one"), [folder]);
  assert.deepEqual(await loadProtection(directory, "two"), []);
  await assert.rejects(saveProtection(directory, "one", [folder, folder]), /Invalid/);
  const entry = { createdAt: "2025-01-01T00:00:00Z", fileCount: 2, totalBytes: "44", quotaUsed: 50 };
  await recordHistory(directory, "one", entry);
  assert.deepEqual(await loadHistory(directory, "one"), [entry]);
  assert.deepEqual(await loadHistory(directory, "two"), []);
  await assert.rejects(recordHistory(directory, "one", { ...entry, totalBytes: "-1" }), /Invalid/);
  await clearHistory(directory, "one");
  assert.deepEqual(await loadHistory(directory, "one"), []);
  assert.deepEqual(await loadProtection(directory, "one"), [folder]);
});

test("protected folder ancestry is checked live and fails closed before deletion", async () => {
  const deleted = [];
  let protectedFolders = [{ id: "protected", path: "/Old name" }];
  const { service } = fixture({ deleteItem: async (id) => deleted.push(id) });
  service.protectionStore = {
    load: async () => protectedFolders,
    save: async (_drive, folders) => { protectedFolders = folders; },
  };
  await service.signIn(clientId);
  service.scanDrive = async () => [
    { id: "protected", path: "/Renamed", type: "Folder" },
    { ...items[0], parentRefId: "child" },
  ];
  await service.scan();
  service.client.get = async (url) => {
    if (url.includes("/me/drive?")) return { id: "drive-one", quota: { used: 100, total: 1000 } };
    const id = decodeURIComponent(url.match(/\/items\/([^?]+)/)[1]);
    if (id === "one") return { id, name: "one.mp4", size: 42, file: {}, eTag: '"one"', parentReference: { id: "child" } };
    if (id === "child") return { id, folder: {}, parentReference: { id: "protected" } };
    throw new Error("unexpected lookup");
  };
  let result = await service.delete(["one"], "DELETE");
  assert.equal(result.deleted, 0);
  assert.match(result.report.skipped[0].reason, /protected/);
  assert.deepEqual(deleted, []);
  await service.setProtection("protected", false);
  await service.setProtection("protected", true);
  assert.equal(protectedFolders[0].path, "/Renamed");
  service.client.get = async (url) => {
    if (url.includes("/items/one?")) return { id: "one", name: "one.mp4", size: 42, file: {}, eTag: '"one"', parentReference: { id: "child" } };
    throw new Error("folder lookup failed");
  };
  result = await service.delete(["one"], "DELETE");
  assert.equal(result.invalidated, true);
  assert.match(result.report.failed[0].reason, /folder lookup failed/);
  assert.deepEqual(deleted, []);
});

test("folder protection is rechecked after confirmation, including for reopened scans", async () => {
  let moved = false;
  const { service, deleted } = fixture({ confirm: async () => { moved = true; return true; } });
  service.protectionStore = { load: async () => [{ id: "protected", path: "/Private" }], save: async () => {} };
  await service.signIn(clientId);
  service.scanDrive = async () => [{ ...items[0], parentRefId: "child" }];
  await service.scan();
  const snapshot = service.snapshot();
  await service.loadSnapshot(snapshot);
  service.client.get = async (url) => {
    const id = decodeURIComponent(url.match(/\/items\/([^?]+)/)[1]);
    if (id === "one") return { id, name: "one.mp4", size: 42, file: {}, eTag: '"one"', parentReference: { id: "child" } };
    if (id === "child") return { id, folder: {}, parentReference: { id: moved ? "protected" : "root-id" } };
    if (id === "root-id") return { id, folder: {}, root: {} };
    throw new Error("unexpected lookup");
  };
  const result = await service.delete(["one"], "DELETE");
  assert.equal(result.deleted, 0);
  assert.match(result.report.skipped[0].reason, /protected/);
  assert.deepEqual(deleted, []);
});

test("scan history records successful scans and snapshot hashes round-trip", async () => {
  const { service } = fixture();
  const entries = [];
  service.historyStore = {
    record: async (_drive, entry) => entries.unshift(entry),
    load: async () => entries,
    clear: async () => { entries.length = 0; },
  };
  await service.signIn(clientId);
  service.scanDrive = async () => [{ ...items[0], sha1: "a".repeat(40) }, items[1]];
  await service.scan();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].totalBytes, "141");
  const snapshot = service.snapshot();
  assert.equal(snapshot.files[0].sha1, "a".repeat(40));
  await service.loadSnapshot(snapshot);
  assert.equal(entries.length, 1);
  assert.equal(service.snapshot().files[0].sha1, "a".repeat(40));
  const invalid = structuredClone(snapshot);
  invalid.files[0].sha1 = "bad";
  await assert.rejects(service.loadSnapshot(invalid), /Invalid file/);
  await service.clearHistory();
  assert.equal((await service.history()).entries.length, 0);
});

test("video preview streams only validated Microsoft URLs with bounded ranges and revocation", async () => {
  const calls = [];
  const errors = [];
  const stream = createPreviewStream({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206, headers: { "content-range": "bytes 0-3/4", "content-length": "4" },
      });
    },
    onError: (message) => errors.push(message),
  });
  assert.throws(() => stream.open({ url: "https://files.1drv.com.attacker.test/private", bytes: 4, mimeType: "video/mp4" }), /unsupported download address/);
  assert.throws(() => stream.open({ url: "https://example.files.1drv.com/path", bytes: 4, mimeType: "text/html" }), /not supported/);
  const url = stream.open({ url: "https://example.files.1drv.com/path?secret=hidden", bytes: 4, mimeType: "video/mp4" });
  assert.doesNotMatch(url, /secret|1drv/);
  const response = await stream.handle(new Request(url, { headers: { range: "bytes=0-" } }));
  assert.equal(response.status, 206);
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3, 4]);
  assert.equal(calls[0].options.redirect, "manual");
  assert.equal(calls[0].options.headers.Range, "bytes=0-3");
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.equal((await stream.handle(new Request(url, { headers: { range: "bytes=1-2,3-4" } }))).status, 416);
  assert.equal((await stream.handle(new Request("cleaner-preview://video/other"))).status, 404);
  stream.close();
  assert.equal(calls[0].options.signal.aborted, true);
  assert.equal((await stream.handle(new Request(url))).status, 404);
  assert.deepEqual(errors, []);

  let errorUrl;
  const failed = createPreviewStream({ fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://attacker.test/" } }), onError: (message, url) => { errors.push(message); errorUrl = url; } });
  const failedUrl = failed.open({ url: "https://example.files.1drv.com/path?secret=hidden", bytes: 4, mimeType: "video/mp4" });
  assert.equal((await failed.handle(new Request(failedUrl))).status, 502);
  assert.doesNotMatch(errors[0], /secret|attacker/);
  assert.equal(errorUrl, failedUrl);

  let requested;
  const large = createPreviewStream({ fetchImpl: async (_url, options) => {
    requested = options.headers.Range;
    return new Response(new Uint8Array(), { status: 206, headers: { "content-range": "bytes 0-8388607/10000000", "content-length": "8388608" } });
  } });
  const largeUrl = large.open({ url: "https://example.files.1drv.com/path", bytes: 10000000, mimeType: "video/webm" });
  const bounded = await large.handle(new Request(largeUrl, { headers: { range: "bytes=0-" } }));
  assert.equal(bounded.status, 206);
  assert.equal(requested, "bytes=0-8388607");
  await bounded.body.cancel();
  large.close();
});

test("preview metadata is restricted to current scanned media", async () => {
  const { service } = fixture();
  await service.signIn(clientId);
  await service.scan();
  await assert.rejects(service.previewFile("missing"), /Select a supported image or video/);
  service.client.get = async (url) => ({
    id: url.includes("/items/other?") ? "other" : "one", size: 42, file: { mimeType: "video/mp4" },
    "@microsoft.graph.downloadUrl": "https://example.files.1drv.com/private",
  });
  assert.deepEqual(await service.previewFile("one"), { url: "https://example.files.1drv.com/private", bytes: 42, mimeType: "video/mp4" });
  assert.deepEqual(await service.previewFile("other"), { url: "https://example.files.1drv.com/private", bytes: 42, mimeType: "image/jpeg" });
  service.videos.set("doc", { id: "doc", path: "/note.txt", isVideo: false });
  await assert.rejects(service.previewFile("doc"), /Select a supported image or video/);
  service.videos.set("heic", { id: "heic", path: "/photo.heic", isVideo: false });
  assert.deepEqual(await service.previewFile("heic"), { unsupported: "format" });

  let finish;
  service.client.get = () => new Promise((resolve) => { finish = resolve; });
  const pending = service.previewFile("other");
  assert.equal(service.busy, false);
  service.videos.clear();
  finish({ id: "other", size: 42, file: {}, "@microsoft.graph.downloadUrl": "https://example.files.1drv.com/private" });
  await assert.rejects(pending, /scan changed/);
});

test("image preview streams bounded content and rejects unsupported, oversized, or invalid responses", async () => {
  const requests = [];
  const errors = [];
  const stream = createPreviewStream({
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206, headers: { "content-range": "bytes 0-3/4", "content-length": "4" },
      });
    },
    onError: (message) => errors.push(message),
  });
  const source = "https://example.files.1drv.com/photo?secret=hidden";
  assert.throws(() => stream.open({ url: source, bytes: 4, mimeType: "image/svg+xml" }), /not supported/);
  assert.throws(() => stream.open({ url: source, bytes: 8 * 1024 * 1024 + 1, mimeType: "image/jpeg" }), /larger than 8 MiB/);
  const url = stream.open({ url: source, bytes: 4, mimeType: "image/jpeg" });
  assert.match(url, /^cleaner-preview:\/\/image\//);
  assert.doesNotMatch(url, /secret|1drv/);
  const response = await stream.handle(new Request(url));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3, 4]);
  assert.equal(requests[0].options.headers.Range, "bytes=0-3");
  assert.equal(requests[0].options.redirect, "manual");
  stream.close();
  assert.equal((await stream.handle(new Request(url))).status, 404);
  assert.deepEqual(errors, []);

  const bad = createPreviewStream({
    fetchImpl: async () => new Response(new Uint8Array([1, 2, 3, 4, 5]), {
      status: 206, headers: { "content-range": "bytes 0-3/4", "content-length": "4" },
    }),
  });
  const badUrl = bad.open({ url: source, bytes: 4, mimeType: "image/png" });
  await assert.rejects((await bad.handle(new Request(badUrl))).arrayBuffer(), /exceeded/);
  bad.close();
});

test("media preview resolves a missing download annotation via a validated Graph redirect", async () => {
  const { service } = fixture();
  await service.signIn(clientId);
  await service.scan();
  const requested = [];
  service.client.get = async (url) => {
    const id = url.includes("/items/other?") ? "other" : "one";
    return { id, size: 42, file: { mimeType: id === "one" ? "video/mp4" : "image/jpeg" } };
  };
  service.client.getDownloadUrl = async (id) => {
    requested.push(id);
    return `https://example.files.1drv.com/${id}?secret=private`;
  };
  assert.equal((await service.previewFile("one")).url, "https://example.files.1drv.com/one?secret=private");
  assert.equal((await service.previewFile("other")).url, "https://example.files.1drv.com/other?secret=private");
  assert.deepEqual(requested, ["one", "other"]);
  service.client.get = async () => ({ id: "other", size: 42, file: {}, "@microsoft.graph.downloadUrl": " " });
  assert.equal((await service.previewFile("other")).url, "https://example.files.1drv.com/other?secret=private");
  service.client.getDownloadUrl = async () => "https://attacker.example/file";
  await assert.rejects(service.previewFile("other"), /unsupported download address/);
  service.client.getDownloadUrl = async () => { throw new Error("Graph redirect failed"); };
  await assert.rejects(service.previewFile("other"), /Graph redirect failed/);

  let finish;
  service.client.getDownloadUrl = () => new Promise((resolve) => { finish = resolve; });
  const pending = service.previewFile("other");
  await new Promise(setImmediate);
  service.videos.clear();
  finish("https://example.files.1drv.com/other");
  await assert.rejects(pending, /scan changed/);
});

test("desktop scans every file type but excludes folders and shortcuts", async () => {
  const { service, events } = fixture();
  await assert.rejects(service.signIn("bad-id"), /valid application/);
  await assert.rejects(service.scan(), /Sign in/);
  await service.signIn(clientId);
  assert.deepEqual((await service.scan()).map((item) => item.id), ["one", "two", "other"]);
  assert.deepEqual(events.filter((event) => event.type === "scan" && event.phase !== "storage"), [
    { type: "scan", items: 3, videos: 2, completedFolders: 1, pendingFolders: 0, phase: "complete" },
  ]);
});

test("cancelled scan discards results and suppresses late progress even if traversal resolves", async () => {
  const { service, events } = fixture();
  await service.signIn(clientId);
  let finish;
  let report;
  let signal;
  service.scanDrive = (_client, progress, abortSignal) => {
    report = progress;
    signal = abortSignal;
    return new Promise((resolve) => { finish = resolve; });
  };
  const pending = service.scan(7);
  await new Promise((resolve) => setImmediate(resolve));
  report({ items: 1 }, "update");
  service.cancelScan();
  assert.equal(signal.aborted, true);
  report({ items: 2 }, "update");
  finish(items);
  await assert.rejects(pending, /Scan cancelled/);
  assert.deepEqual(events.filter((event) => event.type === "scan" && event.phase !== "storage"), [{ type: "scan", items: 1, phase: "update", scanId: 7 }]);
  await assert.rejects(service.delete(["one"], "DELETE"), /valid files/);
  assert.equal(service.busy, false);
});

test("desktop deletion requires valid scanned selections, exact phrase and final confirmation", async () => {
  let confirmed = 0;
  const { service, deleted } = fixture({ confirm: async (count, bytes) => {
    confirmed += 1;
    assert.equal(count, 2);
    assert.equal(bytes, "141");
    return false;
  } });
  await service.signIn(clientId);
  await service.scan();
  await assert.rejects(service.delete(["one"], "delete"), /Type DELETE/);
  await assert.rejects(service.delete(["folder"], "DELETE"), /valid files/);
  await assert.rejects(service.delete(["shortcut"], "DELETE"), /valid files/);
  await assert.rejects(service.delete(["one", "one"], "DELETE"), /valid files/);
  const result = await service.delete(["one", "two"], "DELETE");
  assert.equal(result.cancelled, true);
  assert.equal(result.deleted, 0);
  assert.equal(result.report.skipped.length, 2);
  assert.equal(confirmed, 1);
  assert.deepEqual(deleted, []);
});

test("desktop deletes selected non-video files only", async () => {
  const { service, deleted } = fixture();
  await service.signIn(clientId);
  await service.scan();
  await service.delete(["other"], "DELETE");
  assert.deepEqual(deleted, ["other"]);
});

test("saved scans omit credentials and links, require the matching drive, and recheck versions", async () => {
  const { service, deleted } = fixture({ getItem: (id) => {
    const row = items.find((item) => item.id === id);
    return { id, name: row.path.slice(1), size: row.bytes, file: {}, eTag: id === "one" ? '"changed"' : row.eTag, parentReference: { id: row.parentRefId } };
  } });
  await service.signIn(clientId);
  await service.scan();
  const snapshot = service.snapshot();
  assert.equal(snapshot.driveId, "drive-one");
  assert.equal(snapshot.files.length, 3);
  assert.equal(JSON.stringify(snapshot).includes("token"), false);
  assert.equal(JSON.stringify(snapshot).includes("webUrl"), false);
  await assert.rejects(service.loadSnapshot({ ...snapshot, driveId: "other-drive" }), /different OneDrive/);
  await assert.rejects(service.loadSnapshot({ ...snapshot, files: [...snapshot.files, snapshot.files[0]] }), /Invalid file/);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cleaner-scan-test-"));
  const scanPath = path.join(dir, "scan.json");
  try {
    await writeScan(scanPath, snapshot);
    await service.loadSnapshot(await readScan(scanPath));
    const result = await service.delete(["one", "two"], "DELETE");
    assert.deepEqual(deleted, ["two"]);
    assert.deepEqual(result.report.deleted.map((row) => row.path), ["/two.mov"]);
    assert.match(result.report.skipped[0].reason, /changed/);
    await fs.writeFile(scanPath, "{", "utf8");
    await assert.rejects(readScan(scanPath), /not valid JSON/);
  } finally {
    await fs.unlink(scanPath);
    await fs.rmdir(dir);
  }
});

test("verification failures stop before deletion and report failures and skips", async () => {
  let confirmed = false;
  const { service, deleted } = fixture({
    confirm: async () => { confirmed = true; return true; },
    getItem: (id) => {
      if (id === "two") throw new Error("offline");
      const row = items.find((item) => item.id === id);
      return { id, name: row.path.slice(1), size: row.bytes, file: {}, eTag: row.eTag, parentReference: { id: row.parentRefId } };
    },
  });
  await service.signIn(clientId);
  await service.scan();
  const result = await service.delete(["one", "two", "other"], "DELETE");
  assert.equal(confirmed, false);
  assert.deepEqual(deleted, []);
  assert.equal(result.invalidated, true);
  assert.deepEqual(result.report.failed.map((row) => row.path), ["/two.mov"]);
  assert.deepEqual(result.report.skipped.map((row) => row.path), ["/one.mp4", "/photo.jpg"]);
});

test("missing version metadata, moved files, and missing files are skipped", async () => {
  const { service, deleted } = fixture({ getItem: (id) => {
    if (id === "other") throw Object.assign(new Error("not found"), { status: 404 });
    const row = items.find((item) => item.id === id);
    return { id, name: row.path.slice(1), size: row.bytes, file: {}, eTag: row.eTag, parentReference: { id: "different-parent" } };
  } });
  await service.signIn(clientId);
  await service.scan();
  const snapshot = service.snapshot();
  snapshot.files.find((row) => row.id === "one").eTag = null;
  await service.loadSnapshot(snapshot);
  const result = await service.delete(["one", "two", "other"], "DELETE");
  assert.deepEqual(deleted, []);
  assert.equal(result.report.skipped.length, 3);
  assert.match(result.report.skipped[0].reason, /Version or parent/);
  assert.match(result.report.skipped[1].reason, /changed/);
  assert.match(result.report.skipped[2].reason, /no longer exists/);
});

test("storage returns explicit unavailable quota and rejects missing drive identity", async () => {
  const { service } = fixture();
  await service.signIn(clientId);
  service.client.get = async () => ({ id: "drive-one", quota: {} });
  assert.deepEqual(await service.storage(), { driveId: "drive-one", quota: null });
  service.client.get = async () => ({ quota: { used: 1, total: 10 } });
  await assert.rejects(service.storage(), /drive ID/);
});

test("deletion uses the verified version and reports untouched files after failure", async () => {
  const tags = [];
  const { service } = fixture({ deleteItem: async (id, tag) => {
    tags.push([id, tag]);
    if (id === "two") throw new Error("precondition failed");
  } });
  await service.signIn(clientId);
  await service.scan();
  const result = await service.delete(["one", "two", "other"], "DELETE");
  assert.deepEqual(tags, [["one", '"one"'], ["two", '"two"']]);
  assert.deepEqual(result.report.deleted.map((row) => row.path), ["/one.mp4"]);
  assert.deepEqual(result.report.failed.map((row) => row.path), ["/two.mov"]);
  assert.deepEqual(result.report.skipped.map((row) => row.path), ["/photo.jpg"]);
  assert.equal(result.invalidated, true);
});

test("file inspection accepts only live validated OneDrive links", async () => {
  let webUrl = "https://onedrive.live.com/?id=123";
  const { service } = fixture({ getItem: (id) => ({ id, file: {}, webUrl }) });
  await service.signIn(clientId);
  await service.scan();
  assert.equal(await service.fileUrl("one"), webUrl);
  webUrl = "https://onedrive.live.com.evil.example/";
  await assert.rejects(service.fileUrl("one"), /unexpected file link/);
  await assert.rejects(service.fileUrl("missing"), /current scan/);
});

test("desktop deletion reports progress and requires rescan after a failure", async () => {
  const { service, deleted, events } = fixture({
    deleteItem: async (id) => { if (id === "two") throw new Error("network error"); },
  });
  await service.signIn(clientId);
  await service.scan();
  const result = await service.delete(["one", "two"], "DELETE");
  assert.equal(result.deleted, 1);
  assert.equal(result.invalidated, true);
  assert.match(result.report.failed[0].reason, /state may be uncertain/);
  assert.deepEqual(deleted, ["one"]);
  assert.deepEqual(events.filter((event) => event.type === "deletion" && event.phase !== "checking").map(({ phase, completed, total }) =>
    [phase, completed, total]), [["deleting", 0, 2], ["deleted", 1, 2], ["deleting", 1, 2]]);
  await assert.rejects(service.delete(["two"], "DELETE"), /latest scan/);
});

test("desktop blocks concurrent operations", async () => {
  let release;
  const service = new CleanerService({
    emit: () => {},
    confirm: async () => true,
    createClient: () => ({ signIn: () => new Promise((resolve) => { release = resolve; }) }),
  });
  const signingIn = service.signIn(clientId);
  await assert.rejects(service.scan(), /already in progress/);
  release();
  await signingIn;
});

test("failed account switch clears the previous session and scanned selection", async () => {
  const { service } = fixture();
  await service.signIn(clientId);
  await service.scan();
  await assert.rejects(service.signIn("invalid"), /valid application/);
  await assert.rejects(service.scan(), /Sign in/);
  await assert.rejects(service.delete(["one"], "DELETE"), /Sign in/);
});

test("replacing or retrying device sign-in obtains a fresh code", async () => {
  const originalFetch = global.fetch;
  const events = [];
  const tokenCodes = [];
  const verificationUris = [];
  let requests = 0;
  global.fetch = async (url, options) => {
    if (url.endsWith("/devicecode")) {
      requests += 1;
      return { ok: true, json: async () => ({
        device_code: `device${requests}`, user_code: `CODE${requests}`, message: `Use code CODE${requests}`,
        verification_uri: requests === 1 ? "https://microsoft.com/devicelogin" : "https://www.microsoft.com/link",
        expires_in: 30, interval: requests === 1 ? 60 : "0",
      }) };
    }
    tokenCodes.push(options.body.get("device_code"));
    if (requests === 2) return { ok: false, json: async () => ({ error: "expired_token" }) };
    return { ok: true, json: async () => ({ access_token: "mock", expires_in: 3600 }) };
  };
  let service;
  service = new CleanerService({
    emit: (type, data) => {
      events.push({ type, ...data });
      verificationUris.push(service.verificationUri());
    },
    confirm: async () => false,
    createClient: (id, onSignIn) => new GraphClient(id, true, onSignIn),
  });
  try {
    const first = service.signIn(clientId);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(service.verificationUri(), "https://microsoft.com/devicelogin");
    assert.equal(service.deviceCode(), "CODE1");
    service.cancelSignIn();
    assert.throws(() => service.deviceCode(), /No active sign-in code/);
    await assert.rejects(first, /abort/i);
    assert.throws(() => service.verificationUri(), /No active sign-in code/);
    await assert.rejects(service.signIn(clientId), /Sign-in code expired/);
    await service.signIn(clientId);
    assert.deepEqual(events.map((event) => event.message), ["Use code CODE1", "Use code CODE2", "Use code CODE3"]);
    assert.deepEqual(verificationUris, [
      "https://microsoft.com/devicelogin", "https://www.microsoft.com/link", "https://www.microsoft.com/link",
    ]);
    assert.deepEqual(tokenCodes, ["device2", "device3"]);
  } finally {
    global.fetch = originalFetch;
  }
});

test("desktop opens only the active code's Microsoft verification URI", async () => {
  const events = [];
  let release;
  const service = new CleanerService({
    emit: (type, data) => events.push({ type, ...data }),
    confirm: async () => false,
    createClient: (_id, onSignIn) => ({
      signIn: async (signal) => {
        onSignIn("Visit https://www.microsoft.com/link and enter CODE", {
          verificationUri: "https://www.microsoft.com/link", userCode: "CODE", expiresAt: Date.now() + 10000,
        });
        await new Promise((resolve, reject) => {
          release = resolve;
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    }),
  });
  const signIn = service.signIn(clientId);
  assert.equal(service.verificationUri(), "https://www.microsoft.com/link");
  assert.equal(service.deviceCode(), "CODE");
  assert.match(events[0].message, /CODE/);
  release();
  await signIn;
  assert.throws(() => service.verificationUri(), /No active sign-in code/);
  assert.throws(() => service.deviceCode(), /No active sign-in code/);
});

test("desktop rejects unexpected verification URLs and expires pending codes", async () => {
  for (const uri of ["https://microsoft.com.evil.example/link", "http://www.microsoft.com/link", "https://www.microsoft.com/link?next=evil"]) {
    const service = new CleanerService({
      emit: () => assert.fail("must not display untrusted URL"),
      confirm: async () => false,
      createClient: (_id, onSignIn) => ({ signIn: async () => onSignIn("code", { verificationUri: uri, expiresAt: Date.now() + 10000 }) }),
    });

    await assert.rejects(service.signIn(clientId), /unexpected sign-in address/);
  }
  const service = new CleanerService({
    emit: () => {},
    confirm: async () => false,
    createClient: (_id, onSignIn) => ({
      signIn: async (signal) => {
        onSignIn("code", { verificationUri: "https://www.microsoft.com/link", userCode: "CODE", expiresAt: Date.now() + 20 });
        await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      },
    }),
  });
  const signIn = service.signIn(clientId);
  assert.equal(service.verificationUri(), "https://www.microsoft.com/link");
  await assert.rejects(signIn, /Sign-in code expired/);
  assert.throws(() => service.verificationUri(), /No active sign-in code/);
  assert.throws(() => service.deviceCode(), /No active sign-in code/);
});

test("desktop rejects a missing sign-in code instead of exposing an unusable copy control", async () => {
  const service = new CleanerService({
    emit: () => assert.fail("must not emit an invalid code"),
    confirm: async () => false,
    createClient: (_id, onSignIn) => ({
      signIn: async () => onSignIn("code", { verificationUri: "https://www.microsoft.com/link", expiresAt: Date.now() + 10000 }),
    }),
  });
  await assert.rejects(service.signIn(clientId), /invalid sign-in code/);
  assert.throws(() => service.deviceCode(), /No active sign-in code/);
});
