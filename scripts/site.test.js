const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { createIcon } = require("../desktop/icon");

test("development launcher uses branded macOS bundles and direct Electron elsewhere", () => {
  const vm = require("node:vm");
  const root = path.join(__dirname, "..");
  const script = fs.readFileSync(path.join(__dirname, "start.js"), "utf8");
  for (const [platform, arch, directory] of [
    ["darwin", "x64", "mac"], ["darwin", "arm64", "mac-arm64"], ["win32", "x64"], ["linux", "x64"],
  ]) {
    const builds = [];
    let launched;
    const mockedRequire = (name) => {
      if (name === "electron") return "/synthetic/electron";
      if (name === "node:child_process") return {
        spawnSync: (_executable, args) => { builds.push(args); return { status: 0 }; },
        spawn: (executable, args) => { launched = { executable, args }; return { on() {} }; },
      };
      return require(name);
    };
    mockedRequire.resolve = require.resolve;
    vm.runInNewContext(script, {
      require: mockedRequire, __dirname, console,
      process: { platform, arch, execPath: process.execPath, exit() { throw new Error("Unexpected launcher exit"); } },
    });
    if (platform === "darwin") {
      assert.equal(builds.length, 2);
      assert.ok(builds[1].includes(`--${arch}`));
      assert.equal(launched.executable, path.join(root, "build", "dev", directory, "OneDrive File Cleaner.app", "Contents", "MacOS", "OneDrive File Cleaner"));
      assert.equal(launched.args.length, 0);
    } else {
      assert.equal(builds.length, 0);
      assert.equal(launched.executable, "/synthetic/electron");
      assert.equal(launched.args[0], root);
    }
  }
});

test("desktop and website branding use the generated icon", () => {
  const root = path.join(__dirname, "..");
  const icon = createIcon(256);
  for (const file of ["desktop/icon.png", "docs/icon.png"]) {
    assert.deepEqual(fs.readFileSync(path.join(root, file)), icon, file);
  }
  for (const file of ["desktop/index.html", "docs/index.html", "docs/_layouts/guide.html"]) {
    const dom = new JSDOM(fs.readFileSync(path.join(root, file), "utf8"));
    try {
      assert.equal(dom.window.document.querySelector(".brand-icon, .brand-mark").getAttribute("src"), "icon.png");
      if (file.startsWith("docs/")) assert.equal(dom.window.document.querySelector('link[rel="icon"]').getAttribute("href"), "icon.png");
    } finally {
      dom.window.close();
    }
  }
});

test("product page has valid local navigation and bundled assets", () => {
  const directory = path.join(__dirname, "..", "docs");
  const dom = new JSDOM(fs.readFileSync(path.join(directory, "index.html"), "utf8"));
  try {
    const document = dom.window.document;
    assert.match(document.querySelector("h1").textContent, /Find the space/);
    for (const link of document.querySelectorAll('a[href^="#"]')) {
      assert.ok(document.getElementById(link.getAttribute("href").slice(1)), link.outerHTML);
    }
    for (const asset of document.querySelectorAll("img[src], link[rel=stylesheet]")) {
      const source = asset.getAttribute("src") || asset.getAttribute("href");
      assert.ok(fs.existsSync(path.join(directory, source)), source);
    }
    const diagram = new JSDOM(fs.readFileSync(path.join(directory, "diagrams", "transfer-flow.svg"), "utf8"), { contentType: "image/svg+xml" });
    try {
      assert.equal(diagram.window.document.documentElement.localName, "svg");
      assert.ok(diagram.window.document.querySelector("title")?.textContent.trim());
      assert.ok(diagram.window.document.querySelector("desc")?.textContent.trim());
      assert.match(diagram.window.document.documentElement.textContent, /Files.ReadWrite/);
      assert.match(diagram.window.document.documentElement.textContent, /photoslibrary.appendonly/);
      assert.match(diagram.window.document.documentElement.textContent, /originals remain unchanged/i);
    } finally { diagram.window.close(); }
    assert.match(document.getElementById("safety").textContent, /recycle bin/i);
    assert.match(document.getElementById("install").textContent, /Work and school accounts are not supported/);
    assert.match(document.getElementById("features").textContent, /slider.*MiB/i);
    assert.match(document.getElementById("features").textContent, /chart segment/i);
    assert.match(document.getElementById("install").textContent, /remember its app ID on this device/i);
    assert.match(document.getElementById("photos").textContent, /Copy media to Google Photos/i);
    assert.match(document.getElementById("photos").textContent, /OneDrive originals unchanged/i);
    assert.match(document.getElementById("how-it-works").textContent, /directly between the app and each provider/i);
    assert.equal(document.querySelector("#how-it-works img").getAttribute("src"), "diagrams/transfer-flow.svg");
    assert.match(document.getElementById("install").textContent, /step-by-step setup wizard.*OneDrive is required.*Google Photos is optional/i);
    const roadmap = document.getElementById("roadmap");
    assert.match(roadmap.textContent, /Google Photos media copying is available/i);
    assert.match(roadmap.textContent, /destinations are not available yet/i);
    assert.match(roadmap.textContent, /Google Drive.*iCloud.*Amazon S3.*Azure Blob Storage/);
    assert.equal(roadmap.querySelector("a").href, "https://github.com/mariotristan/onedrive-cleaner/issues/1");
  } finally {
    dom.window.close();
  }
});

test("guide page uses the shared layout and links to real Markdown sections", () => {
  const directory = path.join(__dirname, "..", "docs");
  const markdown = fs.readFileSync(path.join(directory, "guide.md"), "utf8");
  const homepage = new JSDOM(fs.readFileSync(path.join(directory, "index.html"), "utf8"));
  const layout = new JSDOM(fs.readFileSync(path.join(directory, "_layouts", "guide.html"), "utf8"));
  try {
    assert.match(markdown, /^---\s+layout: guide\s+title: Complete guide\s+---/);
    assert.equal(fs.existsSync(path.join(directory, ".nojekyll")), false);
    assert.ok(homepage.window.document.querySelectorAll('a[href="guide.html"]').length >= 2);
    assert.match(layout.window.document.querySelector("article").textContent, /\{\{\s*content\s*\}\}/);
    const headings = [...markdown.matchAll(/^## (.+)$/gm)].map((match) => match[1].toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-"));
    for (const link of layout.window.document.querySelectorAll('.guide-toc a[href^="#"]')) {
      assert.ok(headings.includes(link.getAttribute("href").slice(1)), link.outerHTML);
    }
    assert.ok(fs.existsSync(path.join(directory, layout.window.document.querySelector('link[rel="stylesheet"]').getAttribute("href"))));
  } finally {
    homepage.window.close();
    layout.window.close();
  }
});
