const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { publishRelease } = require("./publish-release");

const sha = "a".repeat(40);
const tag = `build-${sha}`;
const names = ["installer-win-x64.exe", "installer-mac-x64.dmg", "installer-mac-arm64.dmg",
  "installer-linux-amd64.deb", "installer-linux-x86_64.AppImage"];
const digest = `sha256:${createHash("sha256").update("installer").digest("hex")}`;
const assets = () => names.map((name) => ({ name, size: 9, digest, state: "uploaded" }));

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cleaner-release-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await Promise.all(names.map((name) => fs.writeFile(path.join(directory, name), "installer")));
  return { directory, repository: "owner/repo", sha, token: "test-token" };
}

function mock(responses, calls) {
  return async (url, options) => {
    calls.push({ url: String(url), ...options });
    const [status, value] = responses.shift() || [500, "Unexpected request"];
    return {
      status,
      ok: status >= 200 && status < 300,
      json: async () => value,
      text: async () => JSON.stringify(value),
    };
  };
}

test("creates a commit tag and draft, uploads every installer, then publishes", async (t) => {
  const calls = [];
  const request = mock([
    [404, {}], [201, {}], [200, []],
    [201, { id: 1, draft: true, upload_url: "https://uploads.github.com/repos/owner/repo/releases/1/assets{?name,label}" }],
    [200, []], [201, {}], [201, {}], [201, {}], [201, {}], [201, {}], [200, {}],
  ], calls);
  await publishRelease({ ...await fixture(t), request });
  assert.deepEqual(JSON.parse(calls[1].body), { ref: `refs/tags/${tag}`, sha });
  assert.equal(JSON.parse(calls[3].body).tag_name, tag);
  assert.equal(JSON.parse(calls[3].body).draft, true);
  const uploaded = calls.slice(5, 10).map((call) => new URL(call.url).searchParams.get("name"));
  assert.deepEqual(uploaded.sort(), names.slice().sort());
  assert.ok(calls.slice(5, 10).every((call) => call.body.toString() === "installer"));
  assert.equal(calls[10].method, "PATCH");
  assert.deepEqual(JSON.parse(calls[10].body), { draft: false });
});

test("a retry reuses the release and its matching installer", async (t) => {
  const calls = [];
  const request = mock([
    [200, { object: { type: "commit", sha } }],
    [200, [{ id: 1, tag_name: tag }]],
    [200, assets()],
  ], calls);
  await publishRelease({ ...await fixture(t), request });
  assert.equal(calls.length, 3);
});

test("a retry publishes a draft once its installer is present", async (t) => {
  const calls = [];
  const request = mock([
    [200, { object: { type: "commit", sha } }],
    [200, [{ id: 1, tag_name: tag, draft: true }]],
    [200, assets()],
    [200, {}],
  ], calls);
  await publishRelease({ ...await fixture(t), request });
  assert.equal(calls[3].method, "PATCH");
  assert.deepEqual(JSON.parse(calls[3].body), { draft: false });
});

test("refuses conflicting tags or assets and surfaces API errors", async (t) => {
  const input = await fixture(t);
  await assert.rejects(publishRelease({ ...input, request: mock([
    [200, { object: { type: "commit", sha: "b".repeat(40) } }],
  ], []) }), /does not point/);
  await assert.rejects(publishRelease({ ...input, request: mock([
    [200, { object: { type: "commit", sha } }], [200, [{ id: 1, tag_name: tag }]],
    [200, [{ ...assets()[0], digest: "sha256:different" }, ...assets().slice(1)]],
  ], []) }), /different contents/);
  await assert.rejects(publishRelease({ ...input, request: mock([[403, "Forbidden"]], []) }), /403/);
});

test("rejects incomplete installer sets before making GitHub requests", async (t) => {
  const input = await fixture(t);
  await fs.unlink(path.join(input.directory, names[1]));
  const calls = [];
  await assert.rejects(publishRelease({ ...input, request: mock([], calls) }), /Expected Windows/);
  assert.equal(calls.length, 0);
});

test("a retry uploads missing installers and then publishes the draft", async (t) => {
  const calls = [];
  const request = mock([
    [200, { object: { type: "commit", sha } }],
    [200, [{ id: 1, tag_name: tag, draft: true, upload_url: "https://uploads.github.com/repos/owner/repo/releases/1/assets{?name,label}" }]],
    [200, assets().slice(1)], [201, {}], [200, {}],
  ], calls);
  await publishRelease({ ...await fixture(t), request });
  assert.equal(new URL(calls[3].url).searchParams.get("name"), names[0]);
  assert.equal(calls[4].method, "PATCH");
});

test("refuses invalid release credentials and untrusted upload URLs", async (t) => {
  const input = await fixture(t);
  const calls = [];
  await assert.rejects(publishRelease({ ...input, repository: "invalid/repo/extra", request: mock([], calls) }), /valid repository/);
  assert.equal(calls.length, 0);
  const request = mock([
    [200, { object: { type: "commit", sha } }],
    [200, [{ id: 1, tag_name: tag, draft: true, upload_url: "https://example.com/upload{?name,label}" }]],
    [200, []],
  ], calls);
  await assert.rejects(publishRelease({ ...input, request }), /Unexpected release upload URL/);
  assert.equal(calls.length, 3);
});

test("finds releases and assets beyond the first page without duplicating uploads", async (t) => {
  const calls = [];
  const otherReleases = Array.from({ length: 100 }, (_, i) => ({ id: i + 10, tag_name: `other-${i}` }));
  const otherAssets = Array.from({ length: 100 }, (_, i) => ({ name: `other-${i}` }));
  const request = mock([
    [200, { object: { type: "commit", sha } }],
    [200, otherReleases],
    [200, [{ id: 1, tag_name: tag }]],
    [200, otherAssets],
    [200, assets()],
  ], calls);
  await publishRelease({ ...await fixture(t), request });
  assert.equal(calls.length, 5);
  assert.match(calls[2].url, /page=2/);
  assert.match(calls[4].url, /page=2/);
});
