const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function lineCoverage(report) {
  const match = report.match(/^\s*(?:ℹ\s*)?all files\s*\|\s*(\d+(?:\.\d+)?)\s*\|/m);
  if (!match || Number(match[1]) > 100) throw new Error("Could not find a valid aggregate line coverage percentage.");
  return Number(match[1]).toFixed(2);
}

function badge(percentage) {
  if (!/^(?:\d{1,2}|100)\.\d{2}$/.test(percentage) || Number(percentage) > 100) {
    throw new Error("Invalid coverage percentage.");
  }
  const color = Number(percentage) >= 90 ? "#2e7d32" : "#b42318";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="157" height="20" role="img" aria-label="line coverage: ${percentage}%">
<title>line coverage: ${percentage}%</title>
<rect width="157" height="20" rx="3" fill="#555"/>
<path fill="${color}" d="M92 0h62a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3H92z"/>
<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,sans-serif" font-size="11">
<text x="46" y="14">line coverage</text><text x="124.5" y="14">${percentage}%</text>
</g></svg>
`;
}

if (require.main === module) {
  const root = path.join(__dirname, "..");
  const command = require("../package.json").scripts["test:coverage"].split(" ");
  if (command.shift() !== "node") throw new Error("Expected test:coverage to invoke node.");
  const result = spawnSync(process.execPath, command, { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status !== 0) {
    process.exitCode = result.status || 1;
  } else {
    const percentage = lineCoverage(result.stdout);
    fs.writeFileSync(path.join(root, "docs", "coverage.svg"), badge(percentage));
    console.log(`Updated coverage badge: ${percentage}%`);
  }
}

module.exports = { lineCoverage, badge };
