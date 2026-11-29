const test = require("node:test");
const assert = require("node:assert/strict");
const { lineCoverage, badge } = require("./coverage-badge");

test("extracts aggregate line coverage, not an individual file or branch percentage", () => {
  const report = "ℹ  example.js | 99.00 | 50.00 | 80.00 |\nℹ all files | 94.32 | 91.47 | 94.94 |\n";
  assert.equal(lineCoverage(report), "94.32");
  assert.match(badge(lineCoverage(report)), /line coverage: 94\.32%/);
  assert.match(badge("94.32"), /#2e7d32/);
  assert.match(badge("89.99"), /#b42318/);
});

test("rejects missing, invalid or out-of-range coverage instead of publishing a misleading badge", () => {
  for (const report of ["", "all files | NaN |", "all files | 100.01 |"]) {
    assert.throws(() => lineCoverage(report), /valid aggregate/);
  }
  for (const value of ["<script>", "100.01", "-1.00", "90"]) {
    assert.throws(() => badge(value), /Invalid coverage/);
  }
});
