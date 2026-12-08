const { spawn, spawnSync } = require("node:child_process");
const path = require("node:path");

const root = path.join(__dirname, "..");
const electron = require("electron");
let executable = electron;
let args = [root];

if (process.platform === "darwin") {
  const icon = spawnSync(process.execPath, [path.join(__dirname, "prepare-icon.js")], { cwd: root, stdio: "inherit" });
  if (icon.error) throw icon.error;
  if (icon.status !== 0) process.exit(icon.status ?? 1);
  const builder = require.resolve("electron-builder/cli.js");
  const electronDist = path.join(path.dirname(require.resolve("electron/package.json")), "dist");
  const build = spawnSync(process.execPath, [
    builder, "--mac", "--dir", `--${process.arch}`, "--publish", "never",
    `-c.electronDist=${electronDist}`, "-c.directories.output=build/dev", "-c.mac.identity=null", "-c.npmRebuild=false",
  ], { cwd: root, stdio: "inherit" });
  if (build.error) throw build.error;
  if (build.status !== 0) process.exit(build.status ?? 1);
  executable = path.join(root, "build", "dev", process.arch === "x64" ? "mac" : `mac-${process.arch}`, "OneDrive File Cleaner.app", "Contents", "MacOS", "OneDrive File Cleaner");
  args = [];
}

const child = spawn(executable, args, { cwd: root, stdio: "inherit" });
child.on("error", (error) => { console.error(`Could not launch the desktop app: ${error.message}`); process.exitCode = 1; });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
