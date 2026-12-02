const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { GraphClient, scan, createScanProgress, isVideo, csvCell, sortRows, parseSelection, clean, browse, writeReport } = require("./onedrive-sizes");

const rows = [
  { id: "folder", parentId: "root", type: "Folder", path: "/folder", bytes: 42 },
  { id: "file", parentId: "folder", type: "File", path: "/folder/file", bytes: 42 },
  { id: "other", parentId: "root", type: "File", path: "/other", bytes: 1 },
];

test("scan cancellation interrupts Graph requests, refresh and throttling waits", async () => {
  const originalFetch = global.fetch;
  const client = new GraphClient("client");
  const graphUrl = "https://graph.microsoft.com/v1.0/me/drive/root/children";
  try {
    client.expiresAt = Date.now() + 60000;
    global.fetch = async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    let controller = new AbortController();
    let pending = client.get(graphUrl, controller.signal);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });

    client.expiresAt = 0;
    client.refreshToken = "test";
    controller = new AbortController();
    pending = client.get(graphUrl, controller.signal);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });

    client.expiresAt = Date.now() + 60000;
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      return { ok: false, status: 429, headers: { get: () => "120" } };
    };
    controller = new AbortController();
    pending = client.get(graphUrl, controller.signal);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(calls, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test("Graph deletion sends the supplied version precondition", async () => {
  const originalFetch = global.fetch;
  const client = new GraphClient("client");
  client.expiresAt = Date.now() + 60000;
  try {
    let options;
    global.fetch = async (_url, request) => { options = request; return { ok: true }; };
    await client.delete("item", '"version"');
    assert.equal(options.headers["If-Match"], '"version"');
    assert.equal(options.method, "DELETE");
    global.fetch = async () => ({ ok: false, status: 412 });
    await assert.rejects(client.delete("item", '"version"'), (error) => error.status === 412);
  } finally {
    global.fetch = originalFetch;
  }
});

test("Graph download URL retrieval captures only the manual content redirect", async () => {
  const originalFetch = global.fetch;
  const client = new GraphClient("client");
  client.accessToken = "private-token";
  client.expiresAt = Date.now() + 60000;
  const signedUrl = "https://example.files.1drv.com/private";
  const calls = [];
  try {
    global.fetch = async (url, options) => {
      calls.push({ url, options });
      return new Response(null, { status: 302, headers: { location: signedUrl } });
    };
    assert.equal(await client.getDownloadUrl("item/one"), signedUrl);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://graph.microsoft.com/v1.0/me/drive/items/item%2Fone/content");
    assert.equal(calls[0].options.redirect, "manual");
    assert.equal(calls[0].options.headers.Authorization, "Bearer private-token");
    assert.ok(calls.every((call) => call.url !== signedUrl));
  } finally {
    global.fetch = originalFetch;
  }
});

test("cancelled traversal discards a late page and does not report completion", async () => {
  const controller = new AbortController();
  const phases = [];
  let finish;
  const pending = scan({
    get: (_url, signal) => {
      assert.equal(signal, controller.signal);
      return new Promise((resolve) => { finish = resolve; });
    },
  }, (_state, phase) => phases.push(phase), controller.signal);
  controller.abort();
  finish({ value: [] });
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(phases, ["start"]);
});

function prompts(...answers) {
  return async () => {
    assert.ok(answers.length, "unexpected prompt");
    return answers.shift();
  };
}

test("sorting groups file extensions case-insensitively and keeps non-files separate", () => {
  const items = [
    { id: "folder", type: "Folder", path: "/folder.txt", bytes: 100 },
    { id: "plain", type: "File", path: "/plain", bytes: 50 },
    { id: "dotfile", type: "File", path: "/.gitignore", bytes: 60 },
    { id: "trailing", type: "File", path: "/name.", bytes: 20 },
    { id: "zip", type: "File", path: "/archive.tar.ZIP", bytes: 80 },
    { id: "small", type: "File", path: "/a.JPG", bytes: 1 },
    { id: "large", type: "File", path: "/dir/b.jpg", bytes: 10 },
    { id: "shortcut", type: "Shortcut", path: "/link.jpg", bytes: 200 },
    { id: "package", type: "Package", path: "/package.jpg", bytes: 300 },
  ];
  assert.deepEqual(sortRows(items, "type").map((row) => row.id), [
    "large", "small", "zip", "dotfile", "plain", "trailing", "folder", "package", "shortcut",
  ]);
  assert.deepEqual(sortRows(items, "size").map((row) => row.id), [
    "package", "shortcut", "folder", "zip", "dotfile", "plain", "trailing", "large", "small",
  ]);
  assert.equal(items[0].id, "folder");
  assert.throws(() => sortRows(items, "invalid"), /--sort must be size or type/);
});

test("cleanup selection refers to the type-sorted listing", async () => {
  const items = [
    { id: "zip", parentId: "root", type: "File", path: "/z.zip", bytes: 100 },
    { id: "jpg", parentId: "root", type: "File", path: "/a.jpg", bytes: 1 },
  ];
  const deleted = [];
  const output = [];
  await clean({ delete: async (id) => deleted.push(id) }, sortRows(items, "type"), prompts("1", "DELETE"), (line) => output.push(line));
  assert.match(output[1], /a\.jpg/);
  assert.deepEqual(deleted, ["jpg"]);
});

test("interactive sorting rewrites CSV and deletion uses the final ordering", async () => {
  const items = [
    { id: "zip", parentId: "root", type: "File", path: "/z.zip", bytes: 100, url: "" },
    { id: "jpg", parentId: "root", type: "File", path: "/a.jpg", bytes: 1, url: "" },
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onedrive-browse-test-"));
  const output = path.join(dir, "report.csv");
  const snapshots = [];
  const deleted = [];
  const printed = [];
  try {
    await browse({ delete: async (id) => deleted.push(id) }, items, {
      ask: prompts("type", "size", "type", "delete", "1", "DELETE"),
      save: async (sorted) => {
        await writeReport(output, sorted);
        snapshots.push(fs.readFileSync(output, "utf8"));
      },
      top: 1,
      cleanMode: true,
      print: (line) => printed.push(line),
    });
    assert.match(snapshots[0].split("\r\n")[1], /a\.jpg/);
    assert.match(snapshots[1].split("\r\n")[1], /z\.zip/);
    assert.match(snapshots[2].split("\r\n")[1], /a\.jpg/);
    assert.ok(printed.some((line) => /^1\. .*a\.jpg/.test(line)));
    assert.deepEqual(deleted, ["jpg"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only browsing rejects deletion and propagates report errors", async () => {
  const output = [];
  await browse({}, rows, {
    ask: prompts("delete", ""),
    save: async () => assert.fail("unexpected save"),
    top: 1,
    cleanMode: false,
    print: (line) => output.push(line),
  });
  assert.match(output[0], /Enter size, type/);
  await assert.rejects(browse({}, rows, {
    ask: prompts("type"),
    save: async () => { throw new Error("disk full"); },
    top: 1,
    cleanMode: false,
    print: () => assert.fail("must not report successful update"),
  }), /disk full/);
});

test("CLI applies the requested order to display and CSV", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onedrive-sort-test-"));
  const script = `
    if (process.env.MOCK_ANSWERS) {
      Object.defineProperty(process.stdin, "isTTY", { value: true });
      Object.defineProperty(process.stdout, "isTTY", { value: true });
      const answers = JSON.parse(process.env.MOCK_ANSWERS);
      require("node:readline/promises").createInterface = () => ({
        question: async () => {
          if (!answers.length) throw new Error("unexpected prompt");
          return answers.shift();
        },
        close: () => {},
      });
    }
    global.fetch = async (url) => {
      let body;
      if (url.endsWith("/devicecode")) body = { device_code: "test", message: "Sign in", expires_in: 30, interval: "0" };
      else if (url.endsWith("/token")) body = { access_token: "test", expires_in: 3600 };
      else {
        console.error("mock scan request");
        body = { value: [
          { id: "zip", name: "big.zip", size: 100, file: {} },
          { id: "jpg", name: "small.jpg", size: 1, file: {} }
        ] };
      }
      return { ok: true, json: async () => body };
    };
    require("./onedrive-sizes").main(process.argv.slice(1)).catch((error) => { console.error(error.message); process.exitCode = 1; });
  `;
  try {
    for (const [mode, first] of [["size", "big.zip"], ["type", "small.jpg"]]) {
      const output = path.join(dir, `${mode}.csv`);
      const result = spawnSync(process.execPath, [
        "-e", script, "--", "--client-id", "00000000-0000-0000-0000-000000000000",
        ...(mode === "type" ? ["--sort", "type"] : []), "--output", output,
      ], { cwd: __dirname, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.indexOf(first) < result.stdout.indexOf(first === "big.zip" ? "small.jpg" : "big.zip"));
      assert.match(fs.readFileSync(output, "utf8").split("\r\n")[1], new RegExp(first.replace(".", "\\.")));
    }
    const output = path.join(dir, "interactive.csv");
    const result = spawnSync(process.execPath, [
      "-e", script, "--", "--client-id", "00000000-0000-0000-0000-000000000000",
      "--output", output,
    ], {
      cwd: __dirname,
      encoding: "utf8",
      env: { ...process.env, MOCK_ANSWERS: JSON.stringify(["type", "size", "type", ""]) },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal((result.stderr.match(/mock scan request/g) || []).length, 1);
    assert.equal((result.stdout.match(/CSV updated/g) || []).length, 3);
    assert.match(fs.readFileSync(output, "utf8").split("\r\n")[1], /small\.jpg/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("selection requires unique, valid item numbers", () => {
  assert.deepEqual(parseSelection(" 3, 1 ", 3), [2, 0]);
  assert.deepEqual(parseSelection(" ", 3), []);
  for (const value of ["0", "4", "1,1", "1,", "-1", "1.5"]) {
    assert.throws(() => parseSelection(value, 3));
  }
});

test("clean requires exact confirmation and deletes selected IDs only", async () => {
  const deleted = [];
  const client = { delete: async (id) => deleted.push(id) };
  await clean(client, rows, prompts("3", "yes"), () => {});
  assert.deepEqual(deleted, []);
  await clean(client, rows, prompts("3,1", "DELETE"), () => {});
  assert.deepEqual(deleted, ["other", "folder"]);
});

test("clean retries invalid selections and allows an empty selection to cancel", async () => {
  const deleted = [];
  const output = [];
  await clean(
    { delete: async (id) => deleted.push(id) },
    rows,
    prompts("4", ""),
    (line) => output.push(line),
  );
  assert.deepEqual(deleted, []);
  assert.ok(output.some((line) => /between 1 and 3/.test(line)));
  assert.match(output.at(-1), /Nothing was deleted/);
});

test("clean rejects overlapping selection without deletion", async () => {
  const deleted = [];
  const output = [];
  await clean({ delete: async (id) => deleted.push(id) }, rows, prompts("1,2"), (line) => output.push(line));
  assert.deepEqual(deleted, []);
  assert.match(output.at(-1), /inside another selected item/);
});

test("clean stops on failure and reports completed deletions", async () => {
  const deleted = [];
  const output = [];
  const client = {
    delete: async (id) => {
      if (id === "folder") throw new Error("network error");
      deleted.push(id);
    },
  };
  await assert.rejects(
    clean(client, rows, prompts("3,1", "DELETE"), (line) => output.push(line)),
    /after 1 successful deletion.*state may be uncertain/,
  );
  assert.deepEqual(deleted, ["other"]);
  assert.ok(output.some((line) => /Deleting 1 of 2/.test(line)));
  assert.ok(output.some((line) => /Deleted 1 of 2/.test(line)));
  assert.ok(output.some((line) => /Deleting 2 of 2/.test(line)));
  assert.ok(!output.some((line) => /Deleted 2 of 2/.test(line)));
});

test("scan follows pages and folders but not shortcuts", async () => {
  const urls = [];
  const progress = [];
  const client = {
    get: async (url) => {
      urls.push(url);
      if (urls.length === 1) {
        return {
          value: [
            { id: "folder", name: "folder", size: 42, folder: {} },
            { id: "shortcut", name: "shortcut", size: 0, remoteItem: {}, folder: {} },
          ],
          "@odata.nextLink": "https://graph.microsoft.com/next",
        };
      }
      if (urls.length === 2) return { value: [{ id: "other", name: "other", size: 1, file: {} }] };
      return { value: [{ id: "file", name: "file", size: 42, file: {} }] };
    },
  };
  const found = await scan(client, (state, phase) => progress.push({ ...state, phase }));
  assert.equal(urls.length, 3);
  assert.deepEqual(
    found.map((row) => [row.id, row.parentId, row.type]),
    [
      ["folder", "root", "Folder"],
      ["file", "folder", "File"],
      ["other", "root", "File"],
      ["shortcut", "root", "Shortcut"],
    ],
  );
  assert.equal(csvCell('a"b'), '"a""b"');
  assert.deepEqual(progress.map(({ items, completedFolders, pendingFolders, phase }) =>
    [items, completedFolders, pendingFolders, phase]), [
    [0, 0, 1, "start"], [2, 0, 1, "update"], [3, 1, 1, "update"],
    [4, 2, 0, "update"], [4, 2, 0, "complete"],
  ]);
});

test("scan retains valid OneDrive SHA-1 hashes only for files", async () => {
  const hash = "ABCDEF0123456789ABCDEF0123456789ABCDEF01";
  const client = { get: async () => ({ value: [
    { id: "valid", name: "valid.mp4", size: 2, file: { hashes: { sha1Hash: hash } } },
    { id: "bad", name: "bad.mp4", size: 2, file: { hashes: { sha1Hash: "bad" } } },
    { id: "missing", name: "missing.mp4", size: 2, file: {} },
  ] }) };
  const rows = await scan(client, () => {});
  assert.equal(rows.find((row) => row.id === "valid").sha1, hash.toLowerCase());
  assert.equal(rows.find((row) => row.id === "bad").sha1, undefined);
  assert.equal(rows.find((row) => row.id === "missing").sha1, undefined);
});

test("scan progress emits bounded newline updates and a final summary", () => {
  const lines = [];
  let time = 0;
  const progress = createScanProgress((line) => lines.push(line), () => time);
  const state = { items: 0, videos: 0, completedFolders: 0, pendingFolders: 1 };
  progress(state, "start");
  time = 1999;
  progress({ ...state, items: 1 }, "update");
  time = 2000;
  progress({ ...state, items: 2, videos: 1 }, "update");
  progress({ ...state, items: 2, videos: 1, completedFolders: 1, pendingFolders: 0 }, "complete");
  assert.equal(lines.length, 3);
  assert.match(lines[1], /2 items, 1 videos found/);
  assert.match(lines[2], /Scan complete.*1 folders completed, 0 queued/);
  assert.ok(lines.every((line) => !/[\r\u001b]/.test(line)));
});

test("video detection uses metadata or extensions but excludes folders and shortcuts", () => {
  for (const item of [
    { name: "no-extension", file: {}, video: {} },
    { name: "clip.bin", file: { mimeType: "VIDEO/MP4" } },
    { name: "clip.MOV", file: {} },
  ]) assert.equal(isVideo(item), true);
  for (const item of [
    { name: "photo.jpg", file: { mimeType: "image/jpeg" } },
    { name: "folder.mp4", folder: {}, file: {}, video: {} },
    { name: "shortcut.mp4", remoteItem: {}, file: {}, video: {} },
    { name: "package.mp4", package: {}, file: {} },
  ]) assert.equal(isVideo(item), false);
});

test("video mode scans nested pages, reports videos only and confirms select-all deletion", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onedrive-videos-test-"));
  const script = `
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    const answers = JSON.parse(process.env.MOCK_ANSWERS);
    require("node:readline/promises").createInterface = () => ({
      question: async () => {
        if (!answers.length) throw new Error("unexpected prompt");
        return answers.shift();
      }, close: () => {},
    });
    global.fetch = async (url, options) => {
      if (options.method === "DELETE") {
        console.log("MOCK DELETE " + url);
        return { ok: true };
      }
      let body;
      if (url.endsWith("/devicecode")) body = { device_code: "test", message: "Sign in", expires_in: 30, interval: "0" };
      else if (url.endsWith("/token")) body = { access_token: "test", expires_in: 3600 };
      else if (url.includes("/root/children")) body = {
        value: [
          { id: "folder", name: "folder", size: 12, folder: {} },
          { id: "link", name: "link.mp4", size: 100, remoteItem: {}, file: {} }
        ],
        "@odata.nextLink": "https://graph.microsoft.com/next"
      };
      else if (url.endsWith("/next")) body = { value: [
        { id: "video1", name: "clip.MP4", size: 5, file: {} },
        { id: "photo", name: "photo.jpg", size: 10, file: {} }
      ] };
      else if (url.includes("/items/folder/children")) body = { value: [
        { id: "video2", name: "movie", size: 7, file: {}, video: {} }
      ] };
      else throw new Error("Unexpected request: " + url);
      return { ok: true, json: async () => body };
    };
    require("./onedrive-sizes").main(process.argv.slice(1)).catch((error) => { console.error(error.message); process.exitCode = 1; });
  `;
  try {
    for (const [confirmation, expectedDeletes] of [["no", 0], ["DELETE", 2]]) {
      const output = path.join(dir, `${confirmation}.csv`);
      const result = spawnSync(process.execPath, [
        "-e", script, "--", "--client-id", "00000000-0000-0000-0000-000000000000",
        "--videos", "--clean", "--output", output,
      ], {
        cwd: __dirname, encoding: "utf8",
        env: { ...process.env, MOCK_ANSWERS: JSON.stringify(["delete", "all", confirmation]) },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Found 2 videos, 12 bytes total/);
      assert.match(result.stdout, /Selected 2 item\(s\), 12 bytes total/);
      assert.equal((result.stdout.match(/MOCK DELETE/g) || []).length, expectedDeletes);
      if (expectedDeletes) {
        assert.match(result.stdout, /MOCK DELETE .*\/video1/);
        assert.match(result.stdout, /MOCK DELETE .*\/video2/);
      }
      const report = fs.readFileSync(output, "utf8");
      assert.match(report, /clip\.MP4/);
      assert.match(report, /folder\/movie/);
      assert.doesNotMatch(report, /photo\.jpg|link\.mp4/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Graph client uses least privilege by default and validates API hosts", async () => {
  assert.equal(new GraphClient("id").scope, "Files.Read offline_access");
  const client = new GraphClient("id", true);
  assert.equal(client.scope, "Files.ReadWrite offline_access");
  await assert.rejects(client.get("https://example.com/"), /unexpected API URL/);
});

test("Graph network failures preserve safe diagnostic codes and distinguish invalid responses", async () => {
  const originalFetch = global.fetch;
  const client = new GraphClient("id");
  client.accessToken = "private-token";
  client.expiresAt = Date.now() + 60000;
  const url = "https://graph.microsoft.com/v1.0/me/drive/root/children?$skiptoken=private";
  try {
    global.fetch = async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("private host"), { code: "ENOTFOUND" }) });
    };
    await assert.rejects(client.get(url), (error) => {
      assert.match(error.message, /Microsoft Graph GET: Network request failed \(ENOTFOUND\)/);
      assert.match(error.message, /DNS, proxy, firewall/);
      assert.doesNotMatch(error.message, /private|skiptoken/);
      return true;
    });
    global.fetch = async () => { throw Object.assign(new Error("timeout"), { name: "TimeoutError" }); };
    await assert.rejects(client.get(url), /Request timed out/);
    global.fetch = async () => ({ ok: false, status: 403 });
    await assert.rejects(client.get(url), /HTTP 403.*permissions and consent/);
    global.fetch = async () => ({ ok: true, json: async () => { throw new SyntaxError("bad json"); } });
    await assert.rejects(client.get(url), /Microsoft returned an invalid response/);
    global.fetch = async () => ({ ok: true, json: async () => { throw new TypeError("socket closed", { cause: { code: "ECONNRESET" } }); } });
    await assert.rejects(client.get(url), /Network request failed \(ECONNRESET\)/);
  } finally {
    global.fetch = originalFetch;
  }
});

test("sign-in reports network failure and preserves cancellation", async () => {
  const originalFetch = global.fetch;
  try {
    global.fetch = async () => { throw new TypeError("fetch failed", { cause: { code: "CERT_HAS_EXPIRED" } }); };
    await assert.rejects(new GraphClient("id").signIn(), /Microsoft sign-in: Network request failed \(CERT_HAS_EXPIRED\)/);
    const controller = new AbortController();
    controller.abort();
    global.fetch = async () => { throw Object.assign(new Error("cancelled"), { name: "AbortError" }); };
    await assert.rejects(new GraphClient("id").signIn(controller.signal), { name: "AbortError" });
  } finally {
    global.fetch = originalFetch;
  }
});

test("device sign-in polls pending authorization and retains the issued refresh token", async () => {
  const originalFetch = global.fetch;
  const calls = [];
  const messages = [];
  const responses = [
    { device_code: "device", user_code: "CODE", verification_uri: "https://www.microsoft.com/link", message: "Sign in", expires_in: 30, interval: "0" },
    { error: "authorization_pending" },
    { access_token: "access", refresh_token: "refresh", expires_in: 3600 },
  ];
  try {
    global.fetch = async (url, options) => {
      calls.push({ url, body: Object.fromEntries(options.body) });
      return { ok: true, json: async () => responses.shift() };
    };
    const client = new GraphClient("client", false, (message, details) => messages.push({ message, details }));
    await client.signIn();
    assert.equal(calls.length, 3);
    assert.equal(calls[0].body.scope, "Files.Read offline_access");
    assert.equal(calls[1].body.device_code, "device");
    assert.equal(messages[0].details.userCode, "CODE");
    assert.equal(client.accessToken, "access");
    assert.equal(client.refreshToken, "refresh");
    assert.ok(client.expiresAt > Date.now());
  } finally {
    global.fetch = originalFetch;
  }
});

test("sign-in rejects missing device codes, failed tokens and expired codes", async () => {
  const originalFetch = global.fetch;
  try {
    global.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    await assert.rejects(new GraphClient("id").signIn(), /HTTP 500/);
    global.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: "access_denied", error_description: "Not permitted" }) });
    await assert.rejects(new GraphClient("id").signIn(), /Not permitted/);
    global.fetch = async (url) => ({ ok: true, json: async () => url.endsWith("/devicecode")
      ? { device_code: "device", expires_in: 30, interval: "0" }
      : { error: "access_denied" } });
    await assert.rejects(new GraphClient("id", false, () => {}).signIn(), /access_denied/);
    global.fetch = async () => ({ ok: true, json: async () => ({ device_code: "device", expires_in: 0 }) });
    await assert.rejects(new GraphClient("id", false, () => {}).signIn(), /code expired/);
  } finally {
    global.fetch = originalFetch;
  }
});

test("Graph refreshes once on unauthorized responses and retains an unrotated refresh token", async () => {
  const originalFetch = global.fetch;
  const calls = [];
  const client = new GraphClient("id");
  client.setTokens({ access_token: "old", refresh_token: "refresh", expires_in: 3600 });
  try {
    global.fetch = async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/token")) return { ok: true, json: async () => ({ access_token: "new", expires_in: 3600 }) };
      if (calls.length === 1) return { ok: false, status: 401 };
      return { ok: true, json: async () => ({ value: [] }) };
    };
    assert.deepEqual(await client.get("https://graph.microsoft.com/v1.0/me/drive"), { value: [] });
    assert.equal(calls[1].options.body.get("refresh_token"), "refresh");
    assert.equal(calls[2].options.headers.Authorization, "Bearer new");
    assert.equal(client.refreshToken, "refresh");
    global.fetch = async (url) => url.endsWith("/token")
      ? { ok: true, json: async () => ({ access_token: "new" }) }
      : { ok: false, status: 401 };
    await assert.rejects(client.get("https://graph.microsoft.com/v1.0/me/drive"), /HTTP 401.*Reconnect/);
    client.refreshToken = null;
    await assert.rejects(client.refresh(), /without a refresh token/);
  } finally {
    global.fetch = originalFetch;
  }
});

test("scan rejects malformed listings and invalid item metadata", async () => {
  for (const [page, message] of [
    [{ value: {} }, /Invalid folder listing/],
    [{ value: [{ name: "missing-id", size: 0 }] }, /Invalid item ID or name/],
    [{ value: [{ id: "one", name: "file", size: -1 }] }, /invalid size/],
    [{ value: [{ id: "one", name: "file", size: 1.5 }] }, /invalid size/],
  ]) {
    await assert.rejects(scan({ get: async () => page }, () => {}), message);
  }
});
