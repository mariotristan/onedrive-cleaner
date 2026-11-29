const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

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
    assert.match(document.getElementById("safety").textContent, /recycle bin/i);
    assert.match(document.getElementById("install").textContent, /Work and school accounts are not supported/);
  } finally {
    dom.window.close();
  }
});
