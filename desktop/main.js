const { app, BrowserWindow, dialog, ipcMain, shell, nativeImage, nativeTheme, powerSaveBlocker, clipboard } = require("electron");
const path = require("node:path");
const { CleanerService } = require("./service");
const { enableSystemCertificates } = require("./system-ca");
const { createIcon } = require("./icon");
const { createScanPowerGuard } = require("./scan-power");
const { writeJson, writeScan, readScan } = require("./scan-file");
const { loadClientId, saveClientId, clearClientId } = require("./client-id-store");

enableSystemCertificates();

let window;
const scanPower = createScanPowerGuard(powerSaveBlocker);
const service = new CleanerService({
  emit: (type, data) => {
    if (window && !window.isDestroyed()) window.webContents.send("progress", { type, data });
  },
  confirm: async (count, bytes, skipped) => {
    const result = await dialog.showMessageBox(window, {
      type: "warning",
      title: "Confirm deletion",
      message: `Move ${count} selected file(s) to the OneDrive recycle bin?`,
      detail: `${bytes} bytes selected.${skipped ? ` ${skipped} file(s) were skipped during verification.` : ""} Recovery depends on OneDrive settings; files may eventually be permanently deleted.`,
      buttons: ["Cancel", "Move to recycle bin"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return result.response === 1;
  },
});

app.whenReady().then(() => {
  window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 860,
    minHeight: 640,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#202020" : "#f3f3f3",
    title: "OneDrive File Cleaner",
    icon: nativeImage.createFromBuffer(createIcon()),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.loadFile(path.join(__dirname, "index.html"));
});

ipcMain.handle("signin", (_event, clientId) => service.signIn(clientId));
ipcMain.handle("load-client-id", () => loadClientId(app.getPath("userData")));
ipcMain.handle("save-client-id", (_event, clientId) => saveClientId(app.getPath("userData"), clientId));
ipcMain.handle("clear-client-id", () => clearClientId(app.getPath("userData")));
ipcMain.handle("cancel-signin", () => service.cancelSignIn());
ipcMain.handle("scan", (_event, scanId) => scanPower.run(() => service.scan(scanId)));
ipcMain.handle("cancel-scan", () => service.cancelScan());
ipcMain.handle("storage", () => service.storage());
ipcMain.handle("delete", (_event, ids, phrase) => service.delete(ids, phrase));
ipcMain.handle("open-file", async (_event, id) => shell.openExternal(await service.fileUrl(id)));
ipcMain.handle("save-scan", async () => {
  const snapshot = service.snapshot();
  const result = await dialog.showSaveDialog(window, { title: "Save scan (contains private file names)", defaultPath: "onedrive-scan.json", filters: [{ name: "JSON", extensions: ["json"] }] });
  if (result.canceled || !result.filePath) return false;
  await writeScan(result.filePath, snapshot);
  return true;
});
ipcMain.handle("load-scan", async () => {
  const result = await dialog.showOpenDialog(window, { title: "Open saved scan", properties: ["openFile"], filters: [{ name: "JSON", extensions: ["json"] }] });
  if (result.canceled || !result.filePaths[0]) return null;
  const data = await readScan(result.filePaths[0]);
  return service.loadSnapshot(data);
});
ipcMain.handle("save-report", async () => {
  if (!service.lastReport) throw new Error("No deletion report is available.");
  const report = structuredClone(service.lastReport);
  const result = await dialog.showSaveDialog(window, { title: "Save deletion report (contains private file names)", defaultPath: "onedrive-deletion-report.json", filters: [{ name: "JSON", extensions: ["json"] }] });
  if (result.canceled || !result.filePath) return false;
  await writeJson(result.filePath, report);
  return true;
});
ipcMain.handle("open-signin", () => shell.openExternal(service.verificationUri()));
ipcMain.handle("open-app-registrations", () => shell.openExternal("https://go.microsoft.com/fwlink/?linkid=2083908"));
ipcMain.handle("copy-signin-code", () => clipboard.writeText(service.deviceCode()));

app.on("before-quit", () => {
  service.cancelScan();
  scanPower.stop();
});
app.on("window-all-closed", () => app.quit());
