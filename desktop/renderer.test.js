const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { JSDOM } = require("jsdom");

function setup(overrides = {}) {
  const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
  const script = fs.readFileSync(path.join(__dirname, "renderer.js"), "utf8");
  const dom = new JSDOM(html, { runScripts: "outside-only" });
  let progress;
  const calls = [];
  dom.window.cleaner = {
    storage: async () => ({ quota: { used: 100, total: 1000 } }),
    onProgress: (callback) => { progress = callback; },
    loadClientId: async () => null,
    saveClientId: async () => {},
    clearClientId: async () => {},
    loadGoogleClientId: async () => null,
    googleClientIdFromEnvironment: async () => null,
    saveGoogleClientId: async () => {},
    clearGoogleClientId: async () => {},
    connectGooglePhotos: async () => {},
    disconnectGooglePhotos: async () => {},
    openGoogleCloudConsole: async () => {},
    previewTransfer: async (ids, destination) => ({ ids, destination, files: [], skipped: [] }),
    transfer: async () => ({ uploaded: [], skipped: [], failed: [] }),
    retryTransfer: async () => ({ uploaded: [], skipped: [], failed: [] }),
    cancelTransfer: async () => {},
    previewOpen: async (id) => ({ url: `cleaner-preview://video/${id}` }),
    previewClose: async () => {},
    protection: async () => ({ available: [], protected: [] }),
    history: async () => ({ entries: [], error: null }),
    openSignIn: async () => {},
    signIn: async (id) => {
      calls.push(["signin", id]);
      progress({ type: "signin", data: { message: "Use code TEST", userCode: "TEST", expiresAt: Date.now() + 30000 } });
    },
    scan: async (scanId) => {
      calls.push(["scan"]);
      progress({ type: "scan", data: { scanId, items: 2, videos: 2, completedFolders: 1, pendingFolders: 0 } });
      return [
        { id: "one", path: "/one.mp4", bytes: 1024, isVideo: true },
        { id: "two", path: "/two.mov", bytes: 2048, isVideo: true },
      ];
    },
    delete: async (ids, phrase) => {
      calls.push(["delete", [...ids], phrase]);
      progress({ type: "deletion", data: { phase: "deleted", completed: 1, total: 1, id: ids[0], path: "/one.mp4" } });
      return { cancelled: false, deleted: 1 };
    },
    ...overrides,
  };
  dom.window.eval(`${script}\n//# sourceURL=${pathToFileURL(path.join(__dirname, "renderer.js")).href}`);
  return { dom, document: dom.window.document, calls, emitProgress: (event) => progress(event) };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("duplicate groups and nested folder totals update without selecting files", async () => {
  const hash = "a".repeat(40);
  const { dom, document, emitProgress } = setup({
    scan: async () => [
      { id: "one", path: "/Parent/one.mp4", bytes: 100, isVideo: true, sha1: hash },
      { id: "two", path: "/Parent/Child/two.mp4", bytes: 100, isVideo: true, sha1: hash },
      { id: "three", path: "/Parent/Child/three.jpg", bytes: 25, isVideo: false },
      { id: "four", path: "/other.mp4", bytes: 100, isVideo: true },
    ],
  });
  try {
    await settle();
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    document.getElementById("scan-button").click();
    await settle();
    const folders = document.getElementById("folder-chart").textContent;
    assert.match(folders, /\/Parent.*225 B/);
    assert.match(folders, /\/Parent\/Child.*125 B/);
    assert.match(document.getElementById("duplicate-summary").textContent, /1 matching group\(s\), 2 files/);
    assert.match(document.getElementById("duplicate-summary").textContent, /\/Parent\/one.mp4/);
    document.getElementById("show-duplicates").click();
    assert.match(document.getElementById("visible-count").textContent, /2 of 4/);
    assert.match(document.getElementById("selected-count").textContent, /^0 files/);
    emitProgress({ type: "deletion", data: { phase: "deleted", completed: 1, total: 1, id: "one", path: "/Parent/one.mp4" } });
    assert.match(document.getElementById("duplicate-summary").textContent, /0 matching group/);
    assert.equal(document.getElementById("show-duplicates").disabled, true);
  } finally { dom.window.close(); }
});

test("protected folder controls and aggregate history surface errors and updates", async () => {
  const folder = { id: "folder", path: "/Private" };
  let protectedFolders = [];
  const { dom, document } = setup({
    protection: async () => ({ available: [folder], protected: protectedFolders }),
    setProtection: async (_id, enabled) => {
      protectedFolders = enabled ? [folder] : [];
      return { available: [folder], protected: protectedFolders };
    },
    history: async () => ({ entries: [
      { createdAt: "2025-01-02T00:00:00Z", fileCount: 2, totalBytes: "100", quotaUsed: null },
      { createdAt: "2025-01-01T00:00:00Z", fileCount: 1, totalBytes: "20", quotaUsed: 50 },
    ], error: "Could not save scan history: disk full" }),
    clearHistory: async () => ({ entries: [], error: null }),
  });
  try {
    await settle();
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    document.getElementById("scan-button").click();
    await settle();
    assert.match(document.getElementById("scan-history").textContent, /\+80 B since previous scan/);
    assert.match(document.getElementById("history-feedback").textContent, /disk full/);
    const picker = document.getElementById("protect-folder");
    picker.value = "folder";
    picker.dispatchEvent(new dom.window.Event("change"));
    document.getElementById("add-protection").click();
    await settle();
    assert.match(document.getElementById("protected-list").textContent, /\/Private/);
    document.querySelector("#protected-list button").click();
    await settle();
    assert.equal(protectedFolders.length, 0);
    document.getElementById("clear-history").click();
    await settle();
    assert.match(document.getElementById("scan-history").textContent, /No recorded scans/);
  } finally { dom.window.close(); }
});

test("selecting media previews it without disrupting multi-selection", async () => {
  let closed = 0;
  const opened = [];
  const { dom, document, emitProgress } = setup({
    scan: async () => [
      { id: "video", path: "/video.mp4", bytes: 42, isVideo: true },
      { id: "image", path: "/image.jpg", bytes: 20, isVideo: false },
      { id: "doc", path: "/note.txt", bytes: 10, isVideo: false },
    ],
    previewOpen: async (id) => { opened.push(id); return { url: `cleaner-preview://${id === "video" ? "video" : "image"}/${id}` }; },
    previewClose: async () => { closed += 1; },
  });
  try {
    await settle();
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    document.getElementById("scan-button").click();
    await settle();
    document.getElementById("file-kind").value = "all";
    document.getElementById("file-kind").dispatchEvent(new dom.window.Event("change"));
    document.querySelector('input[aria-label="Select /video.mp4"]').click();
    await settle();
    assert.equal(document.getElementById("preview-panel").hidden, false);
    assert.equal(document.querySelector("#preview-player video").getAttribute("src"), "cleaner-preview://video/video");
    document.querySelector('input[aria-label="Select /note.txt"]').click();
    await settle();
    assert.deepEqual(opened, ["video"]);
    assert.ok(document.querySelector("#preview-player video"));
    document.querySelector('input[aria-label="Select /image.jpg"]').click();
    await settle();
    assert.deepEqual(opened, ["video", "image"]);
    assert.equal(document.querySelector("#preview-player img").getAttribute("src"), "cleaner-preview://image/image");
    assert.equal(document.querySelector("#preview-player img").getAttribute("alt"), "Preview of /image.jpg");
    assert.match(document.getElementById("selected-count").textContent, /^3 files/);
    document.querySelector("#preview-player img").dispatchEvent(new dom.window.Event("error"));
    assert.match(document.getElementById("preview-feedback").textContent, /could not be displayed/);
    emitProgress({ type: "preview-error", data: { message: "Preview unavailable.", url: "cleaner-preview://image/image" } });
    assert.match(document.getElementById("preview-feedback").textContent, /unavailable/);
    document.getElementById("preview-close").click();
    await settle();
    assert.equal(closed, 1);
    assert.equal(document.getElementById("preview-panel").hidden, true);
    assert.equal(document.getElementById("selected-count").textContent, "3 files");
    assert.equal(document.querySelector("#preview-player img"), null);
    assert.equal(document.querySelector('button[aria-label^="Preview "]'), null);
  } finally { dom.window.close(); }
});

test("preview races, bulk selection, errors and cleanup preserve selection safely", async () => {
  const pending = new Map();
  let closed = 0;
  const { dom, document } = setup({
    previewOpen: (id) => new Promise((resolve, reject) => pending.set(id, { resolve, reject })),
    previewClose: async () => { closed += 1; },
  });
  try {
    await settle();
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    document.getElementById("scan-button").click();
    await settle();
    const first = document.querySelector('input[aria-label="Select /one.mp4"]');
    const second = document.querySelector('input[aria-label="Select /two.mov"]');
    first.click();
    second.click();
    pending.get("one").resolve({ url: "cleaner-preview://video/old" });
    await settle();
    assert.equal(document.querySelector("#preview-player video"), null);
    pending.get("two").reject(new Error("network unavailable"));
    await settle();
    assert.match(document.getElementById("preview-feedback").textContent, /network unavailable/);
    second.click();
    await settle();
    assert.equal(closed, 1);
    assert.equal(document.getElementById("preview-panel").hidden, true);
    document.getElementById("clear-selection").click();
    document.getElementById("select-visible").click();
    await settle();
    assert.equal(pending.size, 2);
    assert.equal(document.getElementById("selected-count").textContent, "2 files");
    document.getElementById("clear-selection").click();
    first.click();
    document.getElementById("clear-selection").click();
    pending.get("one").resolve({ url: "cleaner-preview://video/late" });
    await settle();
    assert.equal(document.getElementById("preview-panel").hidden, true);
    assert.equal(document.querySelector("#preview-player video"), null);
    assert.equal(closed, 2);
  } finally { dom.window.close(); }
});

test("starting a scan or deletion discards pending previews", async () => {
  let resolvePreview;
  const { dom, document } = setup({
    previewOpen: () => new Promise((resolve) => { resolvePreview = resolve; }),
  });
  try {
    await settle();
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    document.getElementById("scan-button").click();
    await settle();
    document.querySelector('input[aria-label="Select /one.mp4"]').click();
    document.getElementById("scan-button").click();
    resolvePreview({ url: "cleaner-preview://video/stale-scan" });
    await settle();
    assert.equal(document.getElementById("preview-panel").hidden, true);
    assert.equal(document.querySelector("#preview-player video"), null);
    document.querySelector('input[aria-label="Select /one.mp4"]').click();
    const confirmation = document.getElementById("confirmation");
    confirmation.value = "DELETE";
    confirmation.dispatchEvent(new dom.window.Event("input"));
    document.getElementById("delete-button").click();
    resolvePreview({ url: "cleaner-preview://video/stale-delete" });
    await settle();
    assert.equal(document.getElementById("preview-panel").hidden, true);
    assert.equal(document.querySelector("#preview-player video"), null);
  } finally { dom.window.close(); }
});

test("preview loading lasts through image decode and ignores stale media events", async () => {
  const { dom, document, emitProgress } = setup({
    scan: async () => [
      { id: "image", path: "/image.jpg", bytes: 42, isVideo: false },
      { id: "video", path: "/video.mp4", bytes: 42, isVideo: true },
    ],
    previewOpen: async (id) => ({ url: `cleaner-preview://${id}/${id}` }),
  });
  try {
    await settle();
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    document.getElementById("scan-button").click();
    await settle();
    document.getElementById("file-kind").value = "all";
    document.getElementById("file-kind").dispatchEvent(new dom.window.Event("change"));
    document.querySelector('input[aria-label="Select /image.jpg"]').click();
    await settle();
    const loading = document.getElementById("preview-loading");
    const player = document.getElementById("preview-player");
    const image = player.querySelector("img");
    assert.equal(loading.hidden, false);
    assert.equal(player.getAttribute("aria-busy"), "true");
    assert.equal(image.hidden, true);
    let finishDecode;
    image.decode = () => new Promise((resolve) => { finishDecode = resolve; });
    image.dispatchEvent(new dom.window.Event("load"));
    await settle();
    assert.equal(loading.hidden, false);
    finishDecode();
    await settle();
    assert.equal(loading.hidden, true);
    assert.equal(image.hidden, false);
    assert.equal(player.getAttribute("aria-busy"), "false");
    assert.equal(document.getElementById("preview-feedback").textContent, "");
    document.querySelector('input[aria-label="Select /video.mp4"]').click();
    await settle();
    assert.equal(loading.hidden, false);
    image.dispatchEvent(new dom.window.Event("error"));
    emitProgress({ type: "preview-error", data: { url: "cleaner-preview://image/image", message: "Old network failure" } });
    assert.equal(document.getElementById("preview-feedback").textContent, "Loading preview...");
    player.querySelector("video").dispatchEvent(new dom.window.Event("loadedmetadata"));
    await settle();
    assert.equal(loading.hidden, true);
    assert.equal(document.getElementById("preview-feedback").textContent, "");
    document.querySelector('input[aria-label="Select /image.jpg"]').click();
    document.querySelector('input[aria-label="Select /image.jpg"]').click();
    await settle();
    const newImage = player.querySelector("img");
    let finishStaleDecode;
    newImage.decode = () => new Promise((resolve) => { finishStaleDecode = resolve; });
    newImage.dispatchEvent(new dom.window.Event("load"));
    document.querySelector('input[aria-label="Select /video.mp4"]').click();
    document.querySelector('input[aria-label="Select /video.mp4"]').click();
    await settle();
    finishStaleDecode();
    await settle();
    assert.equal(loading.hidden, false);
    assert.equal(document.getElementById("preview-feedback").textContent, "Loading preview...");
    emitProgress({ type: "preview-error", data: { url: "cleaner-preview://video/video", message: "Network failed" } });
    assert.equal(loading.hidden, true);
    assert.equal(document.getElementById("preview-feedback").textContent, "Network failed");
    player.querySelector("video").dispatchEvent(new dom.window.Event("loadedmetadata"));
    assert.equal(document.getElementById("preview-feedback").textContent, "Network failed");
    document.getElementById("preview-close").click();
    assert.equal(loading.hidden, true);
    assert.equal(player.getAttribute("aria-busy"), "false");
  } finally { dom.window.close(); }
});

test("unsupported preview formats and sizes show a local placeholder, not a network error", async () => {
  const opened = [];
  const { dom, document } = setup({
    scan: async () => [
      { id: "format", path: "/image.heic", bytes: 42, isVideo: false },
      { id: "size", path: "/large.jpg", bytes: 9 * 1024 * 1024, isVideo: false },
      { id: "network", path: "/network.png", bytes: 42, isVideo: false },
    ],
    previewOpen: async (id) => {
      if (id === "network") throw new Error("Network unavailable");
      return { unsupported: id };
    },
    openFile: async (id) => { opened.push(id); },
  });
  try {
    await settle();
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    document.getElementById("scan-button").click();
    await settle();
    document.getElementById("file-kind").value = "all";
    document.getElementById("file-kind").dispatchEvent(new dom.window.Event("change"));
    for (const [path, reason] of [["/image.heic", /format is not supported/], ["/large.jpg", /larger than 8 MiB/]]) {
      document.querySelector(`input[aria-label="Select ${path}"]`).click();
      await settle();
      assert.match(document.querySelector(".preview-unsupported").textContent, /Not supported/);
      assert.match(document.getElementById("preview-feedback").textContent, reason);
      assert.equal(document.getElementById("preview-loading").hidden, true);
      document.querySelector(".preview-unsupported button").click();
      await settle();
    }
    assert.deepEqual(opened, ["format", "size"]);
    document.querySelector('input[aria-label="Select /network.png"]').click();
    await settle();
    assert.equal(document.querySelector(".preview-unsupported"), null);
    assert.match(document.getElementById("preview-feedback").textContent, /Network unavailable/);
    assert.equal(document.getElementById("preview-loading").hidden, true);
    document.getElementById("preview-close").click();
    assert.equal(document.getElementById("preview-feedback").textContent, "");
  } finally { dom.window.close(); }
});

test("preview close failures are visible and do not clear selected files", async () => {
  const { dom, document } = setup({
    previewClose: async () => { throw new Error("close failed"); },
  });
  try {
    await settle();
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    document.getElementById("scan-button").click();
    await settle();
    document.querySelector('input[aria-label="Select /one.mp4"]').click();
    await settle();
    document.getElementById("preview-close").click();
    await settle();
    assert.match(document.getElementById("status").textContent, /Could not close preview: close failed/);
    assert.equal(document.getElementById("preview-panel").hidden, true);
    assert.equal(document.getElementById("selected-count").textContent, "1 files");
  } finally { dom.window.close(); }
});

test("full-screen connection wizard requires OneDrive and lets users skip optional Google Photos", async () => {
  const { dom, document } = setup();
  const wizard = document.getElementById("connection-wizard");
  try {
    await settle();
    assert.equal(wizard.open, true);
    assert.equal(document.getElementById("connection-step-onedrive").hidden, false);
    assert.equal(document.getElementById("connection-step-google").hidden, true);
    assert.match(document.getElementById("connection-step-onedrive").querySelector(".wizard-step-eyebrow").textContent, /STEP 1 OF 2.*REQUIRED/);
    assert.equal(document.getElementById("connection-step-onedrive").querySelector("fieldset legend").textContent, "Microsoft Entra app");
    assert.match(document.getElementById("connection-step-google").querySelector(".wizard-step-eyebrow").textContent, /STEP 2 OF 2.*OPTIONAL/);
    assert.equal(document.getElementById("connection-step-google").querySelector("fieldset legend").textContent, "Google Cloud OAuth app");
    assert.equal(document.getElementById("google-client-secret").required, true);
    assert.equal(document.getElementById("connection-progress-onedrive").getAttribute("aria-current"), "step");
    assert.equal(document.getElementById("connection-progress-google").hasAttribute("aria-current"), false);
    assert.equal(document.getElementById("connection-next").disabled, true);
    assert.equal(document.getElementById("connection-skip"), null);
    document.getElementById("connection-next").click();
    assert.equal(document.getElementById("connection-step-onedrive").hidden, false);
    wizard.querySelector("summary").click();
    assert.equal(wizard.open, true);
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    assert.match(document.getElementById("connection-wizard-status").textContent, /OneDrive connected/);
    assert.equal(document.getElementById("connection-step-onedrive").hidden, true);
    assert.equal(document.getElementById("connection-step-google").hidden, false);
    assert.equal(document.getElementById("connection-progress-onedrive").classList.contains("is-complete"), true);
    assert.equal(document.getElementById("connection-progress-onedrive-state").textContent, "Connected");
    assert.equal(document.getElementById("connection-progress-google").getAttribute("aria-current"), "step");
    assert.equal(document.activeElement, document.getElementById("connection-step-google"));
    assert.equal(document.getElementById("connection-skip-google").textContent, "Continue with OneDrive only");
    document.getElementById("connection-skip-google").click();
    assert.equal(wizard.open, false);
    assert.equal(document.activeElement, wizard.querySelector("summary"));
    wizard.querySelector("summary").click();
    assert.equal(wizard.open, true);
    document.getElementById("connection-back").click();
    assert.equal(document.getElementById("connection-step-onedrive").hidden, false);
    assert.equal(document.activeElement, document.getElementById("connection-step-onedrive"));
    assert.equal(document.getElementById("signin-form").hidden, false);
  } finally { dom.window.close(); }
});

test("selection actions distinguish Google Photos copies from OneDrive deletion", async () => {
  const { dom, document } = setup();
  try {
    await settle();
    assert.equal(document.getElementById("review-transfer").textContent, "Review copy");
    assert.equal(document.getElementById("delete-button").textContent, "Review OneDrive deletion");
    assert.match(document.getElementById("copy-description").textContent, /Connect Google Photos from Cloud connections/);
    assert.match(document.querySelector(".delete-controls").textContent, /recycle bin/);
    assert.match(document.querySelector(".selection-totals").textContent, /selected size/);
  } finally { dom.window.close(); }
});

test("selecting one picture in a large scan updates selection without rebuilding results", async () => {
  const files = Array.from({ length: 5000 }, (_, index) => ({
    id: `photo-${index}`,
    path: `/Pictures/photo-${index}.jpg`,
    bytes: 1024 + index,
    isVideo: false,
  }));
  const { dom, document } = setup({ scan: async () => files });
  try {
    await settle();
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    document.getElementById("scan-button").click();
    await settle();
    const fileKind = document.getElementById("file-kind");
    fileKind.value = "photos";
    fileKind.dispatchEvent(new dom.window.Event("change"));

    const list = document.getElementById("video-list");
    const firstRow = list.firstElementChild;
    const chart = document.getElementById("storage-pie").firstElementChild;
    const checkbox = [...list.querySelectorAll('input[type="checkbox"]')]
      .find((input) => input.getAttribute("aria-label") === "Select /Pictures/photo-0.jpg");
    const selectedRow = checkbox.closest("tr");
    const selectionStarted = dom.window.performance.now();
    checkbox.checked = true;
    checkbox.dispatchEvent(new dom.window.Event("change"));
    const selectionElapsed = dom.window.performance.now() - selectionStarted;

    assert.equal(list.firstElementChild, firstRow);
    assert.equal(checkbox.closest("tr"), selectedRow);
    assert.equal(document.getElementById("storage-pie").firstElementChild, chart);
    assert.ok(selectionElapsed < 250, `single-file selection took ${selectionElapsed.toFixed(1)} ms`);
    assert.equal(document.getElementById("selected-count").textContent, "1 files");
    assert.equal(document.getElementById("selected-size").textContent, "1.00 KiB");
    assert.equal(document.getElementById("hidden-selection").textContent, "");
    assert.equal(document.getElementById("delete-button").disabled, true);
    assert.equal(document.getElementById("selected-list").childElementCount, 1);

    const review = document.getElementById("selection-review");
    const opened = new Promise((resolve) => review.addEventListener("toggle", resolve, { once: true }));
    review.open = true;
    await opened;
    assert.match(document.getElementById("selected-list").textContent, /photo-0\.jpg/);
    checkbox.checked = false;
    checkbox.dispatchEvent(new dom.window.Event("change"));
    assert.equal(document.getElementById("selected-count").textContent, "0 files");
    assert.equal(document.getElementById("selected-size").textContent, "0 B");
    assert.equal(document.getElementById("selected-list").childElementCount, 0);
  } finally { dom.window.close(); }
});

test("Google Photos transfer requires review and explicit start, and reports verification limits", async () => {
  const calls = [];
  let finishTransfer;
  const report = {
    createdAt: "2026-01-01T00:00:00.000Z",
    destination: { type: "album", title: "Vacation" },
    uploaded: [{ id: "one", path: "/one.mp4", verification: "provider-accepted" }],
    skipped: [{ id: "two", path: "/two.mov", reason: "Unsupported file type." }],
    failed: [],
  };
  const { dom, document } = setup({
    connectGooglePhotos: async (id, secret) => calls.push(["connectGoogle", id, secret]),
    previewTransfer: async (ids, destination) => {
      calls.push(["preview", [...ids], destination]);
      return {
        ids,
        destination,
        files: [{ id: "one", path: "/one.mp4", bytes: 1024, mimeType: "video/mp4" }],
        skipped: [{ id: "two", path: "/two.mov", reason: "Unsupported file type." }],
      };
    },
    transfer: async (ids, destination) => {
      calls.push(["transfer", ids, destination]);
      return new Promise((resolve) => { finishTransfer = () => resolve(report); });
    },
    cancelTransfer: async () => calls.push(["cancelTransfer"]),
    delete: async () => calls.push(["delete"]),
  });
  try {
    await settle();
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    document.getElementById("google-client-id").value = "123456789-test.apps.googleusercontent.com";
    document.getElementById("google-client-secret").value = "test-client-secret";
    document.getElementById("google-client-secret").dispatchEvent(new dom.window.Event("input"));
    document.getElementById("google-photos-button").click();
    await settle();
    assert.deepEqual(calls.find(([kind]) => kind === "connectGoogle"), [
      "connectGoogle", "123456789-test.apps.googleusercontent.com", "test-client-secret",
    ]);
    assert.equal(document.getElementById("google-client-secret").value, "");
    assert.equal(document.getElementById("connection-wizard").open, false);
    assert.match(document.getElementById("connection-wizard-status").textContent, /Google Photos connected/);
    assert.match(document.getElementById("copy-description").textContent, /OneDrive originals stay unchanged/);
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    document.getElementById("scan-button").click();
    await settle();
    document.querySelectorAll('#video-list input[type="checkbox"]')[0].click();
    document.querySelectorAll('#video-list input[type="checkbox"]')[1].click();
    const destination = document.getElementById("photos-destination");
    const reviewCopy = document.getElementById("review-transfer");
    assert.equal(destination.value, "");
    assert.equal(destination.required, true);
    assert.match(document.getElementById("photos-destination-hint").textContent, /required.*choose a destination.*enable review copy/i);
    assert.equal(reviewCopy.disabled, true);
    destination.value = "library";
    destination.dispatchEvent(new dom.window.Event("change"));
    assert.equal(reviewCopy.disabled, false);
    assert.match(document.getElementById("photos-destination-hint").textContent, /library selected.*select review copy/i);
    destination.value = "";
    destination.dispatchEvent(new dom.window.Event("change"));
    assert.equal(reviewCopy.disabled, true);
    reviewCopy.disabled = false;
    reviewCopy.click();
    await settle();
    assert.equal(calls.some(([kind]) => kind === "preview"), false);
    assert.match(document.getElementById("status").textContent, /choose a Google Photos destination/i);
    assert.equal(reviewCopy.disabled, true);
    destination.value = "album";
    destination.dispatchEvent(new dom.window.Event("change"));
    assert.equal(reviewCopy.disabled, false);
    assert.match(document.getElementById("photos-destination-hint").textContent, /new album selected.*enter an album title.*select review copy/i);
    document.getElementById("photos-album-title").value = "Vacation";
    reviewCopy.click();
    await settle();
    assert.equal(document.getElementById("transfer-review").hidden, false);
    assert.match(document.getElementById("transfer-review-files").textContent, /\/one\.mp4/);
    assert.match(document.getElementById("transfer-review-skipped").textContent, /\/two\.mov/);
    assert.equal(calls.some(([kind]) => kind === "transfer"), false);
    document.getElementById("start-transfer").click();
    await settle();
    assert.equal(calls.some(([kind]) => kind === "transfer"), true);
    assert.equal(document.getElementById("cancel-transfer").hidden, false);
    document.getElementById("cancel-transfer").click();
    await settle();
    assert.equal(calls.some(([kind]) => kind === "cancelTransfer"), true);
    finishTransfer();
    await settle();
    assert.match(document.getElementById("transfer-report-list").textContent, /not checksum-verified/);
    assert.equal(calls.some(([kind]) => kind === "delete"), false);
  } finally { dom.window.close(); }
});

test("Google Photos connection requires a nonblank secret and updates the button as it is typed", async () => {
  const calls = [];
  const { dom, document } = setup({
    connectGooglePhotos: async (...args) => calls.push(args),
  });
  try {
    await settle();
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();

    const secret = document.getElementById("google-client-secret");
    const connect = document.getElementById("google-photos-button");
    document.getElementById("google-client-id").value = "123456789-test.apps.googleusercontent.com";
    assert.equal(connect.disabled, true);
    connect.click();
    assert.equal(calls.length, 0);

    secret.value = "  \t ";
    secret.dispatchEvent(new dom.window.Event("input"));
    assert.equal(connect.disabled, true);
    connect.disabled = false;
    connect.click();
    assert.equal(calls.length, 0);
    assert.match(document.getElementById("google-photos-feedback").textContent, /enter the matching client secret/i);
    assert.equal(connect.disabled, true);

    secret.value = " test-client-secret ";
    secret.dispatchEvent(new dom.window.Event("input"));
    assert.equal(connect.disabled, false);
    connect.click();
    await settle();
    assert.deepEqual(calls, [["123456789-test.apps.googleusercontent.com", "test-client-secret"]]);
    assert.equal(secret.value, "");
  } finally { dom.window.close(); }
});

test("Google Photos environment client ID prefills without saving or connecting", async () => {
  const clientId = "123456789-test.apps.googleusercontent.com";
  let storedIdLoads = 0;
  let connections = 0;
  const { dom, document } = setup({
    googleClientIdFromEnvironment: async () => clientId,
    loadGoogleClientId: async () => { storedIdLoads += 1; return null; },
    connectGooglePhotos: async () => { connections += 1; },
  });
  try {
    await settle();
    assert.equal(document.getElementById("google-client-id").value, clientId);
    assert.equal(document.getElementById("remember-google-id").checked, false);
    assert.equal(storedIdLoads, 0);
    assert.equal(connections, 0);
    assert.match(document.getElementById("google-photos-feedback").textContent, /No sign-in or transfer starts automatically/);
  } finally { dom.window.close(); }
});

test("invalid Google Photos environment client ID is shown without connecting", async () => {
  let connections = 0;
  const { dom, document } = setup({
    googleClientIdFromEnvironment: async () => {
      throw new Error("GOOGLE_PHOTOS_CLIENT_ID must be a valid Google OAuth desktop client ID.");
    },
    connectGooglePhotos: async () => { connections += 1; },
  });
  try {
    await settle();
    assert.match(document.getElementById("google-photos-feedback").textContent, /valid Google OAuth desktop client ID/);
    assert.equal(document.getElementById("google-client-id").value, "");
    assert.equal(connections, 0);
  } finally { dom.window.close(); }
});

test("Google Photos callback advances the UI and token-exchange failure clears pending status", async () => {
  let rejectConnection;
  const { dom, document, emitProgress } = setup({
    connectGooglePhotos: () => new Promise((_resolve, reject) => { rejectConnection = reject; }),
  });
  try {
    await settle();
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    document.getElementById("google-client-id").value = "123456789-test.apps.googleusercontent.com";
    document.getElementById("google-client-secret").value = "test-client-secret";
    document.getElementById("google-client-secret").dispatchEvent(new dom.window.Event("input"));
    document.getElementById("google-photos-button").click();
    await settle();
    assert.equal(document.getElementById("google-photos-status").textContent, "Complete authorization in your browser...");
    emitProgress({ type: "google-photos-auth", data: { phase: "token-exchange" } });
    assert.equal(document.getElementById("google-photos-status").textContent, "Authorization received. Finishing sign-in...");
    rejectConnection(new Error("Error invoking remote method 'connect-google-photos': Error: Google sign-in failed (invalid_request) (HTTP 400): Example provider detail. Check the OAuth client setup and try again."));
    await settle();
    assert.equal(document.getElementById("google-photos-status").textContent, "Not connected");
    assert.match(document.getElementById("google-photos-feedback").textContent, /invalid_request.*Example provider detail/);
    assert.doesNotMatch(document.getElementById("google-photos-feedback").textContent, /Error invoking remote method/);
    assert.equal(document.getElementById("connection-wizard").open, true);
  } finally { dom.window.close(); }
});

test("remember app ID is opt-in, restores, updates after sign-in, and clears on opt-out", async () => {
  const firstId = "01234567-89ab-cdef-0123-456789abcdef";
  const nextId = "abcdef01-2345-6789-abcd-ef0123456789";
  let saved = null;
  const overrides = {
    loadClientId: async () => saved,
    saveClientId: async (id) => { saved = id; },
    clearClientId: async () => { saved = null; },
  };
  const first = setup(overrides);
  try {
    await settle();
    const id = first.document.getElementById("client-id");
    const remember = first.document.getElementById("remember-id");
    id.value = firstId;
    id.dispatchEvent(new first.dom.window.Event("input"));
    first.document.getElementById("signin-form").dispatchEvent(new first.dom.window.Event("submit", { cancelable: true }));
    await settle();
    assert.equal(saved, null);
    remember.checked = true;
    remember.dispatchEvent(new first.dom.window.Event("change"));
    first.document.getElementById("signin-form").dispatchEvent(new first.dom.window.Event("submit", { cancelable: true }));
    await settle();
    assert.equal(saved, firstId);
  } finally { first.dom.window.close(); }

  const second = setup(overrides);
  try {
    await settle();
    const id = second.document.getElementById("client-id");
    const remember = second.document.getElementById("remember-id");
    assert.equal(id.value, firstId);
    assert.equal(remember.checked, true);
    id.value = nextId;
    id.dispatchEvent(new second.dom.window.Event("input"));
    second.document.getElementById("signin-form").dispatchEvent(new second.dom.window.Event("submit", { cancelable: true }));
    await settle();
    assert.equal(saved, nextId);
    remember.checked = false;
    remember.dispatchEvent(new second.dom.window.Event("change"));
    await settle();
    assert.equal(saved, null);
  } finally { second.dom.window.close(); }
});

test("a delayed remembered ID never overwrites an edited form", async () => {
  let finishLoad;
  const { dom, document } = setup({ loadClientId: () => new Promise((resolve) => { finishLoad = resolve; }) });
  try {
    const id = document.getElementById("client-id");
    assert.equal(id.disabled, true);
    assert.equal(document.getElementById("signin-button").disabled, true);
    id.value = "typed by user";
    id.dispatchEvent(new dom.window.Event("input"));
    finishLoad("01234567-89ab-cdef-0123-456789abcdef");
    await settle();
    assert.equal(id.value, "typed by user");
    assert.equal(document.getElementById("remember-id").checked, false);
    assert.equal(id.disabled, false);
  } finally { dom.window.close(); }
});

test("remembered ID errors are visible without blocking sign-in, and failed removal keeps the option checked", async () => {
  const { dom, document } = setup({
    loadClientId: async () => { throw new Error("read denied"); },
    saveClientId: async () => { throw new Error("write denied"); },
    clearClientId: async () => { throw new Error("remove denied"); },
  });
  try {
    await settle();
    const feedback = document.getElementById("remember-feedback");
    const remember = document.getElementById("remember-id");
    assert.match(feedback.textContent, /read denied/);
    remember.checked = true;
    remember.dispatchEvent(new dom.window.Event("change"));
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    assert.equal(document.getElementById("connection-state").textContent, "Connected");
    assert.match(feedback.textContent, /write denied/);
    remember.checked = false;
    remember.dispatchEvent(new dom.window.Event("change"));
    await settle();
    assert.equal(remember.checked, true);
    assert.match(feedback.textContent, /remove denied/);
  } finally { dom.window.close(); }
});

test("failed sign-in never saves the app ID", async () => {
  let saves = 0;
  const { dom, document } = setup({
    signIn: async () => { throw new Error("sign-in failed"); },
    saveClientId: async () => { saves += 1; },
  });
  try {
    await settle();
    const remember = document.getElementById("remember-id");
    remember.checked = true;
    remember.dispatchEvent(new dom.window.Event("change"));
    document.getElementById("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    assert.equal(saves, 0);
    assert.match(document.getElementById("status").textContent, /sign-in failed/);
  } finally { dom.window.close(); }
});

test("results tabs support keyboard navigation and preserve filters, selection and preview", async () => {
  const { dom, document } = setup({
    scan: async () => [
      { id: "one", path: "/one.mp4", bytes: 42, isVideo: true, sha1: "a".repeat(40) },
      { id: "two", path: "/two.mov", bytes: 42, isVideo: true, sha1: "a".repeat(40) },
    ],
  });
  const get = (id) => document.getElementById(id);
  const key = (id, value) => get(id).dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));
  try {
    await settle();
    assert.equal(get("files-tab").getAttribute("aria-selected"), "true");
    assert.equal(get("dashboard-tab").disabled, true);
    key("files-tab", "Home");
    assert.equal(document.activeElement, get("files-tab"));
    get("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    get("scan-button").click();
    await settle();
    assert.equal(get("dashboard-tab").disabled, false);
    assert.equal(get("files-panel").hidden, false);
    assert.equal(get("dashboard-tab").getAttribute("aria-controls"), "scan-dashboard");
    assert.equal(get("scan-dashboard").getAttribute("aria-labelledby"), "dashboard-tab");
    assert.equal(get("files-panel").getAttribute("role"), "tabpanel");
    document.querySelector('input[aria-label="Select /one.mp4"]').click();
    await settle();
    const preview = document.querySelector("#preview-player video");
    get("filter").value = "one";
    get("filter").dispatchEvent(new dom.window.Event("input"));
    key("files-tab", "ArrowLeft");
    assert.equal(document.activeElement, get("dashboard-tab"));
    assert.equal(get("dashboard-tab").getAttribute("aria-selected"), "true");
    assert.equal(get("dashboard-tab").tabIndex, 0);
    assert.equal(get("files-tab").tabIndex, -1);
    assert.equal(get("files-panel").hidden, true);
    assert.equal(get("scan-dashboard").hidden, false);
    assert.equal(get("selected-count").textContent, "1 files");
    assert.equal(document.querySelector("#preview-player video"), preview);
    key("dashboard-tab", "End");
    assert.equal(document.activeElement, get("files-tab"));
    assert.equal(get("files-panel").hidden, false);
    assert.equal(get("filter").value, "one");
    assert.equal(document.querySelector('input[aria-label="Select /one.mp4"]').checked, true);
    key("files-tab", "ArrowRight");
    key("dashboard-tab", "ArrowRight");
    assert.equal(get("files-tab").getAttribute("aria-selected"), "true");
    key("files-tab", "Home");
    assert.equal(get("show-duplicates").disabled, false);
    get("show-duplicates").click();
    assert.equal(get("files-tab").getAttribute("aria-selected"), "true");
    assert.equal(get("quick-filter").value, "duplicates");
    get("dashboard-tab").click();
    document.querySelector('#pie-legend button[data-category="videos"]').click();
    assert.equal(get("files-panel").hidden, false);
    assert.equal(get("file-kind").value, "videos");
    assert.equal(get("selected-count").textContent, "1 files");
    get("dashboard-tab").click();
    get("scan-button").click();
    assert.equal(get("dashboard-tab").disabled, true);
    assert.equal(get("files-tab").getAttribute("aria-selected"), "true");
    assert.equal(get("scan-live").hidden, false);
    await settle();
    assert.equal(get("files-panel").hidden, false);
  } finally { dom.window.close(); }
});

test("recycle-bin web option reports cancellation and browser errors without changing selections", async () => {
  let outcome = false;
  let opened = 0;
  const { dom, document } = setup({
    openRecycleBin: async () => {
      opened += 1;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });
  const get = (id) => document.getElementById(id);
  try {
    await settle();
    assert.equal(get("empty-recycle-bin").disabled, true);
    get("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    assert.equal(get("empty-recycle-bin").disabled, false);
    get("scan-button").click();
    await settle();
    document.querySelector('input[aria-label="Select /one.mp4"]').click();
    await settle();
    const preview = document.querySelector("#preview-player video");
    for (const [result, message] of [
      [false, /Cancelled.*Nothing was emptied/],
      [true, /Nothing was emptied by this app/],
      [new Error("Browser unavailable"), /Could not open.*Browser unavailable/],
    ]) {
      outcome = result;
      get("empty-recycle-bin").click();
      assert.equal(get("empty-recycle-bin").disabled, true);
      await settle();
      assert.match(get("recycle-bin-feedback").textContent, message);
      assert.equal(get("empty-recycle-bin").disabled, false);
      assert.equal(get("selected-count").textContent, "1 files");
      assert.equal(document.querySelector("#preview-player video"), preview);
    }
    assert.equal(opened, 3);
    assert.match(get("recycle-bin-hint").textContent, /cannot be undone/);
    get("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    assert.equal(get("recycle-bin-feedback").textContent, "");
    await settle();
  } finally { dom.window.close(); }
});

test("dashboard summarizes all scanned files, ignores filters, and tracks deletions", async () => {
  const { dom, document, emitProgress } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  try {
    dom.window.cleaner.scan = async () => [
      { id: "v", path: "/video.jpg", bytes: 400, isVideo: true },
      { id: "p", path: "/photo.JPG", bytes: 300, isVideo: false },
      { id: "d", path: "/notes.pdf", bytes: 200, isVideo: false },
      { id: "o", path: "/archive.zip", bytes: 100, isVideo: false },
    ];
    assert.equal(element("scan-dashboard").hidden, true);
    assert.equal(element("file-list-heading").hidden, true);
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    element("scan-button").click();
    await settle();
    assert.equal(element("scan-dashboard").hidden, true);
    element("dashboard-tab").click();
    assert.equal(element("scan-dashboard").hidden, false);
    assert.match(element("scan-dashboard").querySelector(".caption").textContent, /all scanned files.*search and filters don't apply/i);
    assert.equal(element("file-list-heading").hidden, false);
    assert.equal(element("file-table").getAttribute("aria-labelledby"), "file-list-title");
    assert.equal(element("file-table").getAttribute("aria-describedby"), "file-list-scope");
    assert.equal(element("file-list-title").textContent, "Filtered file list");
    assert.match(element("file-list-scope").textContent, /only files matching the current search and filters/i);
    assert.equal(element("detailed-dashboard").open, false);
    element("detailed-dashboard").querySelector("summary").click();
    assert.equal(element("detailed-dashboard").open, true);
    assert.deepEqual([...document.querySelectorAll("#storage-pie circle")].slice(1).map((circle) => circle.getAttribute("stroke-dasharray")),
      ["40 60", "30 70", "20 80", "10 90"]);
    assert.deepEqual([...document.querySelectorAll("#storage-pie circle")].slice(1).map((circle) => circle.getAttribute("stroke-dashoffset")),
      ["0", "-40", "-70", "-90"]);
    assert.match(element("pie-legend").textContent, /Videos: 400 B · 1 file · 40%/);
    assert.equal(document.querySelector("#extension-chart .chart-row").textContent, ".jpg700 B · 2 files · 70%");
    const categoryRows = () => [...document.querySelectorAll("#category-chart .chart-row")];
    assert.deepEqual(categoryRows().map((row) => row.textContent), [
      "Videos400 B · 1 file · 40%", "Photos300 B · 1 file · 30%",
      "Documents200 B · 1 file · 20%", "Other100 B · 1 file · 10%",
    ]);
    assert.deepEqual(categoryRows().map((row) => row.querySelector(".chart-fill").style.width), ["40%", "30%", "20%", "10%"]);
    assert.deepEqual([...document.querySelectorAll("#largest-chart .chart-name")].map((node) => node.textContent),
      ["/video.jpg", "/photo.JPG", "/notes.pdf"]);
    element("filter").value = "video";
    element("filter").dispatchEvent(new dom.window.Event("input"));
    assert.equal(document.querySelectorAll("#video-list tr").length, 1);
    assert.equal(categoryRows()[1].textContent, "Photos300 B · 1 file · 30%");
    assert.equal(document.querySelector("#extension-chart .chart-row").textContent, ".jpg700 B · 2 files · 70%");
    emitProgress({ type: "deletion", data: { phase: "deleted", completed: 1, total: 1, id: "v", path: "/video.jpg" } });
    assert.equal(categoryRows()[0].textContent, "Videos0 B · 0 files · 0%");
    assert.equal(document.querySelector("#largest-chart .chart-name").textContent, "/photo.JPG");
    assert.match(element("pie-legend").textContent, /Videos: 0 B · 0 files · 0%/);
    assert.equal(document.querySelectorAll("#storage-pie circle").length, 4);
    assert.equal(document.querySelector("#extension-chart .chart-row").textContent, ".jpg300 B · 1 file · 50%");
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    assert.equal(element("scan-dashboard").hidden, true);
    assert.equal(element("file-list-heading").hidden, true);
    assert.equal(element("category-chart").textContent, "");
    assert.equal(element("detailed-dashboard").open, false);
    assert.equal(element("pie-legend").textContent, "");
    assert.equal(element("extension-chart").textContent, "");
    await settle();
  } finally {
    dom.window.close();
  }
});

test("storage chart and legend filter by the dashboard categories without changing selections", async () => {
  const { dom, document } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  const paths = () => [...document.querySelectorAll("#video-list td.path")].map((cell) => cell.title);
  const legend = (category) => document.querySelector(`#pie-legend button[data-category="${category}"]`);
  const segment = (category) => document.querySelector(`#storage-pie circle[data-category="${category}"]`);
  try {
    dom.window.cleaner.scan = async () => [
      { id: "v", path: "/video.jpg", bytes: 400, isVideo: true },
      { id: "p", path: "/photo.JPG", bytes: 300, isVideo: false },
      { id: "d", path: "/notes.pdf", bytes: 200, isVideo: false },
      { id: "o", path: "/archive.zip", bytes: 100, isVideo: false },
    ];
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    element("scan-button").click();
    await settle();
    element("select-visible").click();
    element("confirmation").value = "DELETE";
    element("filter").value = "no match";
    element("min-size").value = "1";
    element("quick-filter").value = "old";
    segment("photos").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    assert.equal(element("file-kind").value, "photos");
    assert.equal(element("quick-filter").value, "all");
    assert.equal(element("filter").value, "");
    assert.equal(element("min-size").value, "0");
    assert.deepEqual(paths(), ["/photo.JPG"]);
    assert.equal(legend("photos").getAttribute("aria-pressed"), "true");
    assert.equal(segment("photos").classList.contains("pie-active"), true);
    assert.equal(element("selected-count").textContent, "1 files");
    assert.match(element("hidden-selection").textContent, /1 selected file/);
    assert.equal(element("confirmation").value, "");
    assert.match(element("pie-legend").textContent, /Videos: 400 B/);

    legend("other").click();
    assert.deepEqual(paths(), ["/archive.zip"]);
    assert.equal(legend("photos").getAttribute("aria-pressed"), "false");
    legend("documents").click();
    assert.deepEqual(paths(), ["/notes.pdf"]);
    legend("videos").click();
    assert.deepEqual(paths(), ["/video.jpg"]);
    legend("videos").click();
    assert.equal(element("file-kind").value, "all");
    assert.equal(paths().length, 4);
    element("file-kind").value = "photos";
    element("file-kind").dispatchEvent(new dom.window.Event("change"));
    assert.deepEqual(paths(), ["/photo.JPG"]);
    element("file-kind").value = "documents";
    element("file-kind").dispatchEvent(new dom.window.Event("change"));
    assert.deepEqual(paths(), ["/notes.pdf"]);
    element("file-kind").value = "other";
    element("file-kind").dispatchEvent(new dom.window.Event("change"));
    assert.deepEqual(paths(), ["/archive.zip"]);
    element("quick-filter").value = "documents";
    element("quick-filter").dispatchEvent(new dom.window.Event("change"));
    assert.equal(element("file-kind").value, "all");
    assert.deepEqual(paths(), ["/notes.pdf"]);
  } finally { dom.window.close(); }
});

test("minimum-size slider and precise MiB input filter files and preserve deletion safety", async () => {
  const { dom, document, emitProgress } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  const paths = () => [...document.querySelectorAll("#video-list td.path")].map((cell) => cell.title);
  try {
    dom.window.cleaner.scan = async () => [
      { id: "small", path: "/small.mp4", bytes: 512000, isVideo: true },
      { id: "medium", path: "/medium.mp4", bytes: 1048576, isVideo: true },
      { id: "large", path: "/large.mp4", bytes: 3145728, isVideo: true },
    ];
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    element("scan-button").click();
    await settle();
    const slider = element("min-size-slider");
    const input = element("min-size");
    assert.equal(slider.max, "3145728");
    assert.equal(element("min-size-range").textContent, "0 B – 3.00 MiB");
    document.querySelector('#video-list input[aria-label="Select /small.mp4"]').click();
    await settle();
    element("confirmation").value = "DELETE";
    input.value = "0.5";
    input.dispatchEvent(new dom.window.Event("input"));
    assert.deepEqual(paths(), ["/large.mp4", "/medium.mp4"]);
    assert.equal(slider.value, "524288");
    assert.match(element("hidden-selection").textContent, /1 selected file/);
    assert.equal(element("confirmation").value, "");

    slider.value = "2097152";
    slider.dispatchEvent(new dom.window.Event("input"));
    assert.equal(input.value, "2");
    assert.equal(slider.getAttribute("aria-valuetext"), "2.00 MiB");
    assert.deepEqual(paths(), ["/large.mp4"]);
    input.value = "4";
    input.dispatchEvent(new dom.window.Event("input"));
    assert.deepEqual(paths(), []);
    assert.equal(slider.value, slider.max);

    input.value = "";
    input.dispatchEvent(new dom.window.Event("input"));
    assert.equal(input.getAttribute("aria-invalid"), "true");
    assert.match(element("min-size-feedback").textContent, /valid, non-negative/);
    element("confirmation").value = "DELETE";
    element("confirmation").dispatchEvent(new dom.window.Event("input"));
    assert.equal(element("delete-button").disabled, true);
    slider.value = "1048576";
    slider.dispatchEvent(new dom.window.Event("input"));
    assert.equal(input.value, "1");
    assert.equal(input.hasAttribute("aria-invalid"), false);
    assert.deepEqual(paths(), ["/large.mp4", "/medium.mp4"]);
    assert.equal(element("confirmation").value, "");
    slider.value = "0";
    slider.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    assert.equal(slider.value, "31458");
    assert.equal(Number(input.value) * 1048576, 31458);
    emitProgress({ type: "deletion", data: { phase: "deleted", completed: 1, total: 1, id: "large", path: "/large.mp4" } });
    assert.equal(slider.max, "1048576");
    assert.equal(element("min-size-range").textContent, "0 B – 1.00 MiB");
  } finally { dom.window.close(); }
});

test("zero-byte categories remain filterable and chart controls are inactive during operations", async () => {
  const { dom, document } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  let finishSave;
  try {
    dom.window.cleaner.scan = async () => [
      { id: "zero", path: "/empty.txt", bytes: 0, isVideo: false },
      { id: "photo", path: "/photo.jpg", bytes: 10, isVideo: false },
    ];
    dom.window.cleaner.saveScan = () => new Promise((resolve) => { finishSave = resolve; });
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    element("scan-button").click();
    await settle();
    assert.equal(document.querySelector('#storage-pie circle[data-category="documents"]'), null);
    document.querySelector('#pie-legend button[data-category="documents"]').click();
    assert.deepEqual([...document.querySelectorAll("#video-list td.path")].map((cell) => cell.title), ["/empty.txt"]);
    element("save-scan").click();
    assert.equal(document.querySelector('#pie-legend button[data-category="photos"]').disabled, true);
    document.querySelector('#storage-pie circle[data-category="photos"]').dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    assert.equal(element("file-kind").value, "documents");
    finishSave(false);
    await settle();
    assert.equal(document.querySelector('#pie-legend button[data-category="photos"]').disabled, false);
  } finally { dom.window.close(); }
});

test("dashboard handles saved, empty and zero-byte scans and clears when a scan is cancelled", async () => {
  const { dom, document } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  let rejectScan;
  try {
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    dom.window.cleaner.loadScan = async () => ({ files: [
      { id: "zero", path: "/empty.txt", bytes: 0, isVideo: false },
    ], createdAt: "2020-01-01T00:00:00Z" });
    element("load-scan").click();
    await settle();
    element("dashboard-tab").click();
    assert.equal(element("scan-dashboard").hidden, false);
    assert.match(element("category-chart").textContent, /Documents0 B · 1 file · 0%/);
    assert.equal(element("min-size-slider").disabled, true);
    assert.equal(document.querySelector("#largest-chart .chart-fill").style.width, "0%");
    assert.equal(element("pie-empty").hidden, false);
    assert.equal(document.querySelectorAll("#storage-pie circle").length, 1);
    assert.match(element("extension-chart").textContent, /\.txt0 B · 1 file · 0%/);
    dom.window.cleaner.loadScan = async () => ({ files: [], createdAt: "2020-01-01T00:00:00Z" });
    element("load-scan").click();
    await settle();
    assert.match(element("largest-chart").textContent, /No files in this scan/);
    assert.match(element("extension-chart").textContent, /No files in this scan/);
    dom.window.cleaner.scan = () => new Promise((_resolve, reject) => { rejectScan = reject; });
    dom.window.cleaner.cancelScan = async () => { rejectScan(new Error("Scan cancelled.")); };
    element("scan-button").click();
    assert.equal(element("scan-dashboard").hidden, true);
    element("scan-button").click();
    await settle();
    assert.equal(element("scan-dashboard").hidden, true);
  } finally {
    dom.window.close();
  }
});

test("detailed dashboard ranks five extensions by total size and groups files without extensions", async () => {
  const { dom, document } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  try {
    dom.window.cleaner.scan = async () => [
      { id: "1", path: "/first.MP4", bytes: 80, isVideo: true },
      { id: "2", path: "/second.mp4", bytes: 30, isVideo: true },
      { id: "3", path: "/no-extension", bytes: 100, isVideo: false },
      { id: "4", path: "/file.txt", bytes: 90, isVideo: false },
      { id: "5", path: "/file.jpg", bytes: 80, isVideo: false },
      { id: "6", path: "/file.pdf", bytes: 70, isVideo: false },
      { id: "7", path: "/file.zip", bytes: 60, isVideo: false },
    ];
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    element("scan-button").click();
    await settle();
    assert.deepEqual([...document.querySelectorAll("#extension-chart .chart-name")].map((node) => node.textContent),
      [".mp4", "(none)", ".txt", ".jpg", ".pdf"]);
    assert.match(document.querySelector("#extension-chart .chart-row").textContent, /\.mp4110 B · 2 files/);
  } finally {
    dom.window.close();
  }
});

test("quota and saved-scan errors are visible without losing the connection", async () => {
  const { dom, document } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  try {
    dom.window.cleaner.storage = async () => { throw new Error("Quota unavailable"); };
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    assert.equal(element("connection-state").textContent, "Connected");
    assert.match(element("status").textContent, /storage quota could not be loaded: Quota unavailable/);
    dom.window.cleaner.loadScan = async () => null;
    element("load-scan").click();
    await settle();
    assert.equal(document.querySelectorAll("#video-list tr").length, 0);
    dom.window.cleaner.loadScan = async () => { throw new Error("Invalid snapshot"); };
    element("load-scan").click();
    await settle();
    assert.match(element("status").textContent, /Invalid snapshot/);
    assert.equal(element("delete-button").disabled, true);
  } finally {
    dom.window.close();
  }
});

test("in-app client ID help opens registration and reports browser errors", async () => {
  const { dom, document } = setup();
  await settle();
  const help = document.getElementById("setup-help");
  const button = document.getElementById("open-app-registrations");
  const feedback = document.getElementById("setup-feedback");
  let opened = 0;
  try {
    assert.equal(help.open, false);
    help.querySelector("summary").click();
    assert.equal(help.open, true);
    assert.match(help.textContent, /Personal Microsoft accounts only/);
    assert.match(help.textContent, /Allow public client flows/);
    assert.match(help.textContent, /Files\.ReadWrite/);
    dom.window.cleaner.openAppRegistrations = async () => { opened += 1; };
    button.click();
    await settle();
    assert.equal(opened, 1);
    assert.equal(feedback.textContent, "");
    dom.window.cleaner.openAppRegistrations = async () => { throw new Error("Browser unavailable"); };
    button.click();
    await settle();
    assert.match(feedback.textContent, /Could not open app registrations.*Browser unavailable/);
  } finally {
    dom.window.close();
  }
});

test("copy control displays the current code, reports errors and disables it at expiry", async () => {
  const { dom, document, emitProgress } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  let rejectSignIn;
  try {
    dom.window.cleaner.signIn = () => new Promise((_resolve, reject) => { rejectSignIn = reject; });
    dom.window.cleaner.copySignInCode = async () => {};
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    assert.equal(element("connection-next").disabled, true);
    assert.equal(element("connection-skip-google").disabled, true);
    emitProgress({ type: "signin", data: { message: "Sign in", userCode: "ABC123", expiresAt: Date.now() + 200 } });
    assert.equal(element("device-code").textContent, "ABC123");
    assert.equal(element("copy-code").disabled, false);
    element("copy-code").click();
    await settle();
    assert.equal(element("copy-feedback").textContent, "Code copied.");
    dom.window.cleaner.copySignInCode = async () => { throw new Error("Clipboard unavailable"); };
    element("copy-code").click();
    await settle();
    assert.match(element("copy-feedback").textContent, /Could not copy code.*Clipboard unavailable/);
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(element("copy-code").disabled, true);
    assert.equal(element("device-code").textContent, "");
    assert.equal(element("device-panel").hidden, true);
    rejectSignIn(new Error("Sign-in code expired"));
    await settle();
  } finally {
    dom.window.close();
  }
});

test("scan shows live indeterminate progress and discards cancelled and stale results", async () => {
  const { dom, document, emitProgress } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  let rejectScan;
  let nextScanId;
  try {
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    dom.window.cleaner.scan = (id) => {
      nextScanId = id;
      return new Promise((_resolve, reject) => { rejectScan = reject; });
    };
    dom.window.cleaner.cancelScan = async () => { rejectScan(new Error("Scan cancelled.")); };
    element("scan-button").click();
    assert.equal(element("scan-button-label").textContent, "Abort scan");
    assert.equal(element("progress").hidden, false);
    assert.equal(element("progress").hasAttribute("value"), false);
    assert.equal(element("scan-live").hidden, false);
    assert.equal(element("file-table").hidden, true);
    assert.equal(element("empty").hidden, true);
    assert.equal(element("visible-count").textContent, "Scan in progress");
    assert.equal(element("scan-items").textContent, "—");
    emitProgress({ type: "scan", data: { scanId: nextScanId, phase: "storage" } });
    assert.match(element("status").textContent, /Checking OneDrive storage/);
    assert.equal(element("scan-items").textContent, "—");
    emitProgress({ type: "scan", data: { scanId: nextScanId, items: 1758, videos: 3, completedFolders: 296, pendingFolders: 43 } });
    assert.match(element("status").textContent, /Scanning files and folders: 1758 items, 3 videos/);
    assert.equal(element("progress-value").textContent, "1758 items · 296 folders");
    assert.equal(element("scan-items").textContent, (1758).toLocaleString());
    assert.equal(element("scan-videos").textContent, "3");
    assert.equal(element("scan-folders").textContent, "296");
    assert.equal(element("scan-queued").textContent, "43");
    const oldScanId = nextScanId;
    element("scan-button").click();
    assert.equal(element("scan-live-title").textContent, "Stopping your scan");
    emitProgress({ type: "scan", data: { scanId: oldScanId, items: 99, videos: 9, completedFolders: 9, pendingFolders: 0 } });
    assert.equal(element("scan-items").textContent, (1758).toLocaleString());
    await settle();
    assert.match(element("status").textContent, /Scan cancelled/);
    assert.equal(element("scan-button-label").textContent, "Scan OneDrive");
    assert.equal(element("scan-button").disabled, false);
    assert.equal(element("progress").hidden, true);
    assert.equal(element("scan-live").hidden, true);
    assert.equal(element("file-table").hidden, false);
    assert.equal(element("delete-button").disabled, true);
    assert.equal(document.querySelectorAll("#video-list tr").length, 0);

    element("scan-button").click();
    assert.notEqual(nextScanId, oldScanId);
    assert.equal(element("scan-items").textContent, "—");
    emitProgress({ type: "scan", data: { scanId: oldScanId, items: 99, videos: 9, completedFolders: 9, pendingFolders: 0 } });
    assert.equal(element("status").textContent, "Starting scan...");
    assert.equal(element("scan-items").textContent, "—");
    element("scan-button").click();
    await settle();
  } finally {
    dom.window.close();
  }
});

test("abort discards results that arrive while the cancel request is pending", async () => {
  const { dom, document } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  let finishScan;
  let finishCancel;
  try {
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    dom.window.cleaner.scan = () => new Promise((resolve) => { finishScan = resolve; });
    dom.window.cleaner.cancelScan = () => new Promise((resolve) => { finishCancel = resolve; });
    element("scan-button").click();
    element("scan-button").click();
    assert.equal(element("scan-button").disabled, true);
    finishScan([{ id: "late", path: "/late.mp4", bytes: 42, isVideo: true }]);
    await settle();
    finishCancel();
    await settle();
    assert.match(element("status").textContent, /Scan cancelled/);
    assert.equal(document.querySelectorAll("#video-list tr").length, 0);
    assert.equal(element("delete-button").disabled, true);
  } finally {
    dom.window.close();
  }
});

test("account button reflects connection and pending or failed switch state", async () => {
  const { dom, document } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  try {
    assert.equal(element("signin-button").textContent, "Connect account");
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    assert.equal(element("signin-button").textContent, "Switch account");
    element("scan-button").click();
    await settle();
    element("select-visible").click();

    let rejectSwitch;
    dom.window.cleaner.signIn = () => new Promise((_resolve, reject) => { rejectSwitch = reject; });
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    assert.equal(element("signin-button").disabled, true);
    assert.equal(element("signin-button").textContent, "Connect account");
    assert.equal(element("scan-button").disabled, true);
    assert.equal(element("selected-count").textContent, "0 files");
    rejectSwitch(new Error("Switch failed"));
    await settle();
    assert.equal(element("signin-button").disabled, false);
    assert.equal(element("signin-button").textContent, "Connect account");
    assert.equal(element("scan-button").disabled, true);
    assert.match(element("status").textContent, /Switch failed/);
  } finally {
    dom.window.close();
  }
});

test("file filters and ordering preserve hidden selections and reset confirmation", async () => {
  const { dom, document, calls } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  try {
    dom.window.cleaner.scan = async () => [
      { id: "one", path: "/clip.MP4", bytes: 10, isVideo: true },
      { id: "photo", path: "/photo.JPG", bytes: 2000000, isVideo: false },
      { id: "doc", path: "/notes.txt", bytes: 20, isVideo: false },
    ];
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    element("scan-button").click();
    await settle();
    assert.equal(document.querySelectorAll("#video-list tr").length, 1);
    element("select-visible").click();
    element("confirmation").value = "DELETE";
    element("file-kind").value = "all";
    element("file-kind").dispatchEvent(new dom.window.Event("change"));
    assert.equal(element("confirmation").value, "");
    const paths = () => [...document.querySelectorAll("#video-list td.path")].map((cell) => cell.title);
    assert.deepEqual(paths(), ["/photo.JPG", "/notes.txt", "/clip.MP4"]);
    element("sort").value = "name";
    element("sort").dispatchEvent(new dom.window.Event("change"));
    assert.deepEqual(paths(), ["/clip.MP4", "/notes.txt", "/photo.JPG"]);
    element("extension").value = ".jpg";
    element("extension").dispatchEvent(new dom.window.Event("change"));
    assert.deepEqual(paths(), ["/photo.JPG"]);
    assert.match(element("hidden-selection").textContent, /1 selected file.*hidden/);
    element("select-visible").click();
    assert.equal(element("selected-count").textContent, "2 files");
    assert.match(element("selected-list").textContent, /clip\.MP4/);
    element("extension").value = "";
    element("min-size").value = "1";
    element("min-size").dispatchEvent(new dom.window.Event("change"));
    assert.deepEqual(paths(), ["/photo.JPG"]);
    const nameCell = () => document.querySelector("#video-list td.path");
    assert.equal(nameCell().querySelector(".file-name").textContent, "photo.JPG");
    assert.equal(nameCell().querySelector(".file-folder").textContent, "OneDrive root");
    nameCell().click();
    assert.equal(element("selected-count").textContent, "1 files");
    assert.equal(document.querySelector("#video-list tr").classList.contains("selected"), false);
    nameCell().click();
    assert.equal(element("selected-count").textContent, "2 files");
    assert.equal(document.querySelector("#video-list tr").classList.contains("selected"), true);
    element("confirmation").value = "DELETE";
    element("confirmation").dispatchEvent(new dom.window.Event("input"));
    element("delete-button").click();
    await settle();
    assert.deepEqual(calls.at(-1), ["delete", ["one", "photo"], "DELETE"]);
  } finally {
    dom.window.close();
  }
});

test("saved scans, quota, quick filters, inspection and reports appear in the UI", async () => {
  const { dom, document } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  const opened = [];
  const files = [
    { id: "v", path: "/old.mp4", bytes: 100, isVideo: true, modifiedAt: "2001-01-01T00:00:00Z" },
    { id: "p", path: "/photo.jpg", bytes: 200, isVideo: false, modifiedAt: null },
    { id: "d", path: "/notes.pdf", bytes: 50, isVideo: false, modifiedAt: "2001-01-01T00:00:00Z" },
  ];
  try {
    dom.window.cleaner.loadScan = async () => ({ files, createdAt: "2020-01-01T00:00:00Z" });
    dom.window.cleaner.openFile = async (id) => { opened.push(id); };
    dom.window.cleaner.delete = async () => ({
      cancelled: false, deleted: 0,
      report: { deleted: [], failed: [], skipped: [{ path: "/photo.jpg", reason: "Changed" }] },
    });
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    assert.match(element("quota-label").textContent, /100 B used of 1000 B/);
    assert.equal(element("quota-meter").hidden, false);
    element("load-scan").click();
    await settle();
    assert.match(element("status").textContent, /rechecked before deletion/);
    const filter = (value) => {
      element("quick-filter").value = value;
      element("quick-filter").dispatchEvent(new dom.window.Event("change"));
      return [...document.querySelectorAll("#video-list td.path")].map((cell) => cell.title);
    };
    assert.deepEqual(filter("photos"), ["/photo.jpg"]);
    document.querySelector("#video-list .open-column button").click();
    await settle();
    assert.deepEqual(opened, ["p"]);
    assert.equal(element("selected-count").textContent, "0 files");
    element("select-visible").click();
    element("confirmation").value = "DELETE";
    element("confirmation").dispatchEvent(new dom.window.Event("input"));
    element("delete-button").click();
    await settle();
    assert.match(element("report-summary").textContent, /0 deleted, 0 failed, 1 skipped/);
    assert.match(element("report-list").textContent, /photo\.jpg.*Changed/);
    assert.deepEqual(filter("documents"), ["/notes.pdf"]);
    assert.deepEqual(filter("old"), ["/old.mp4", "/notes.pdf"]);
    assert.deepEqual(filter("largest"), ["/photo.jpg", "/old.mp4", "/notes.pdf"]);
  } finally {
    dom.window.close();
  }
});

test("largest quick filter selects only the 50 biggest matching files", async () => {
  const { dom, document } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  try {
    dom.window.cleaner.scan = async () => Array.from({ length: 51 }, (_, i) => ({
      id: String(i), path: `/file-${i}.txt`, bytes: i, isVideo: false, modifiedAt: null,
    }));
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    element("scan-button").click();
    await settle();
    element("quick-filter").value = "largest";
    element("quick-filter").dispatchEvent(new dom.window.Event("change"));
    const paths = [...document.querySelectorAll("#video-list td.path")].map((cell) => cell.title);
    assert.equal(paths.length, 50);
    assert.equal(paths[0], "/file-50.txt");
    assert.equal(paths.includes("/file-0.txt"), false);
  } finally {
    dom.window.close();
  }
});

test("desktop interface scans, filters, reviews selection and confirms deletion", async () => {
  const { dom, document, calls } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  try {
    assert.equal(element("scan-button").disabled, true);
    element("client-id").value = "test-client";
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    assert.equal(element("connection-state").textContent, "Connected");
    element("scan-button").click();
    await settle();
    assert.equal(element("scan-live").hidden, true);
    assert.equal(element("file-table").hidden, false);
    assert.equal(element("video-count").textContent, "2");
    assert.equal(element("video-size").textContent, "3.00 KiB");
    assert.equal(document.querySelectorAll("#video-list tr").length, 2);

    element("filter").value = "one";
    element("filter").dispatchEvent(new dom.window.Event("input"));
    assert.equal(element("visible-count").textContent, "1 of 2 shown");
    element("select-visible").click();
    assert.equal(element("selected-count").textContent, "1 files");
    assert.match(element("selected-list").textContent, /one\.mp4/);
    assert.equal(element("delete-button").disabled, true);
    element("confirmation").value = "DELETE";
    element("confirmation").dispatchEvent(new dom.window.Event("input"));
    assert.equal(element("delete-button").disabled, false);
    element("delete-button").click();
    await settle();
    assert.deepEqual(calls, [["signin", "test-client"], ["scan"], ["delete", ["one"], "DELETE"]]);
    assert.equal(element("video-count").textContent, "1");
    assert.equal(element("selected-count").textContent, "0 files");
    assert.match(element("status").textContent, /Moved 1 file/);
    assert.match(element("category-chart").textContent, /Videos2\.00 KiB · 1 file · 100%/);
    assert.equal(document.querySelector("#largest-chart .chart-name").textContent, "/two.mov");
  } finally {
    dom.window.close();
  }
});

test("desktop interface requires a rescan after uncertain deletion", async () => {
  const { dom, document } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  try {
    dom.window.cleaner.delete = async () => { throw new Error("state may be uncertain"); };
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    element("scan-button").click();
    await settle();
    element("select-visible").click();
    element("confirmation").value = "DELETE";
    element("confirmation").dispatchEvent(new dom.window.Event("input"));
    element("delete-button").click();
    await settle();
    assert.match(element("status").textContent, /state may be uncertain.*Scan again/);
    assert.equal(element("delete-button").disabled, true);
    assert.equal(element("scan-button").disabled, false);
    assert.equal(element("scan-dashboard").hidden, true);
  } finally {
    dom.window.close();
  }
});

test("desktop shows actionable scan errors without Electron IPC boilerplate", async () => {
  const { dom, document } = setup();
  await settle();
  const element = (id) => document.getElementById(id);
  try {
    dom.window.cleaner.scan = async () => {
      throw new Error("Error invoking remote method 'scan': Error: Microsoft Graph GET: Network request failed (ENOTFOUND). Check DNS, then retry.");
    };
    element("signin-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
    await settle();
    element("scan-button").click();
    await settle();
    assert.equal(element("status").textContent, "Scan failed: Microsoft Graph GET: Network request failed (ENOTFOUND). Check DNS, then retry.");
    assert.equal(element("scan-button").disabled, false);
    assert.equal(element("delete-button").disabled, true);
  } finally {
    dom.window.close();
  }
});

test("desktop replaces a pending device code and clears expired codes", async () => {
  let progress;
  let rejectSignIn;
  let attempts = 0;
  const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
  const script = fs.readFileSync(path.join(__dirname, "renderer.js"), "utf8");
  const retryDom = new JSDOM(html, { runScripts: "outside-only" });
  const retryElement = (id) => retryDom.window.document.getElementById(id);
  try {
    retryDom.window.cleaner = {
      onProgress: (callback) => { progress = callback; },
      loadClientId: async () => null,
      signIn: () => {
        attempts += 1;
        progress({ type: "signin", data: { message: `Use code CODE${attempts}`, userCode: `CODE${attempts}`, expiresAt: Date.now() + 30000 } });
        return new Promise((_resolve, reject) => { rejectSignIn = reject; });
      },
      cancelSignIn: async () => { rejectSignIn(new Error("cancelled")); },
    };
    retryDom.window.eval(script);
    await settle();
    retryElement("signin-form").dispatchEvent(new retryDom.window.Event("submit", { cancelable: true }));
    assert.equal(retryElement("device-message").textContent, "Use code CODE1");
    assert.equal(retryElement("device-code").textContent, "CODE1");
    retryElement("new-code").click();
    await settle();
    assert.equal(attempts, 2);
    assert.equal(retryElement("device-message").textContent, "Use code CODE2");
    assert.equal(retryElement("device-code").textContent, "CODE2");
    assert.equal(retryElement("device-panel").hidden, false);
    rejectSignIn(new Error("Sign-in code expired. Run the script again."));
    await settle();
    assert.equal(retryElement("device-panel").hidden, true);
    assert.equal(retryElement("device-message").textContent, "");
    assert.equal(retryElement("device-code").textContent, "");
    assert.equal(retryElement("copy-code").disabled, true);
    assert.match(retryElement("status").textContent, /Connect account to get a new code/);
    assert.equal(retryElement("signin-button").disabled, false);
    retryElement("signin-form").dispatchEvent(new retryDom.window.Event("submit", { cancelable: true }));
    assert.equal(retryElement("device-message").textContent, "Use code CODE3");
    rejectSignIn(new Error("Network error"));
    await settle();
    assert.equal(retryElement("device-panel").hidden, true);
    assert.match(retryElement("status").textContent, /Network error/);
  } finally {
    retryDom.window.close();
  }
});
