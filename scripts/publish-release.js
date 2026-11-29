const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");

async function publishRelease({ repository, sha, token, directory, request = fetch }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[0-9a-f]{40}$/i.test(sha) || !token) {
    throw new Error("A valid repository, commit SHA, and GitHub token are required.");
  }
  const files = await fs.readdir(directory);
  const suffixes = ["-win-x64.exe", "-mac-x64.dmg", "-mac-arm64.dmg", "-linux-amd64.deb", "-linux-x86_64.AppImage"];
  if (files.length !== suffixes.length || suffixes.some((suffix) => files.filter((name) => name.endsWith(suffix)).length !== 1)) {
    throw new Error("Expected Windows, macOS x64 and arm64, and Linux DEB and AppImage installers.");
  }
  const tag = `build-${sha}`;
  const root = `https://api.github.com/repos/${repository}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "onedrive-file-cleaner-release",
  };
  async function api(url, options = {}, allowMissing = false) {
    const response = await request(url, { ...options, headers: { ...headers, ...options.headers } });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub API request failed: ${response.status} ${await response.text()}`);
    return response.json();
  }
  const post = (body) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const ref = await api(`${root}/git/ref/tags/${tag}`, {}, true);
  if (ref && (ref.object.type !== "commit" || ref.object.sha !== sha)) {
    throw new Error(`Existing tag ${tag} does not point to the expected commit.`);
  }
  if (!ref) await api(`${root}/git/refs`, post({ ref: `refs/tags/${tag}`, sha }));

  let release;
  for (let page = 1; ; page++) {
    const releases = await api(`${root}/releases?per_page=100&page=${page}`);
    release = releases.find((item) => item.tag_name === tag);
    if (release || releases.length < 100) break;
  }
  if (!release) {
    release = await api(`${root}/releases`, post({
      tag_name: tag,
      name: `Desktop build ${sha.slice(0, 12)}`,
      generate_release_notes: true,
      draft: true,
    }));
  }
  const existingAssets = [];
  for (let page = 1; ; page++) {
    const assets = await api(`${root}/releases/${release.id}/assets?per_page=100&page=${page}`);
    existingAssets.push(...assets);
    if (assets.length < 100) break;
  }
  for (const name of files.sort()) {
    const file = await fs.readFile(path.join(directory, name));
    const digest = `sha256:${createHash("sha256").update(file).digest("hex")}`;
    const existing = existingAssets.find((asset) => asset.name === name);
    if (existing) {
      if (existing.state !== "uploaded" || existing.size !== file.length || (existing.digest && existing.digest !== digest)) {
        throw new Error(`Installer ${name} already exists with different contents or an incomplete upload.`);
      }
      continue;
    }
    const upload = new URL(release.upload_url.replace(/\{.*$/, ""));
    if (upload.protocol !== "https:" || upload.hostname !== "uploads.github.com") {
      throw new Error("Unexpected release upload URL.");
    }
    upload.searchParams.set("name", name);
    await api(upload.href, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    });
  }
  if (release.draft) {
    await api(`${root}/releases/${release.id}`, { ...post({ draft: false }), method: "PATCH" });
  }
}

if (require.main === module) {
  publishRelease({
    repository: process.env.REPOSITORY,
    sha: process.env.COMMIT_SHA,
    token: process.env.GH_TOKEN,
    directory: process.argv[2],
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { publishRelease };
