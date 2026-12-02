const { app, BrowserWindow, dialog, ipcMain, shell, nativeImage, nativeTheme, powerSaveBlocker, clipboard, protocol } = require("electron");
const path = require("node:path");
const { CleanerService } = require("./service");
const { enableSystemCertificates } = require("./system-ca");
const { createIcon } = require("./icon");
const { createScanPowerGuard } = require("./scan-power");
const { writeJson, writeScan, readScan } = require("./scan-file");
const { loadClientId, saveClientId, clearClientId } = require("./client-id-store");
const { googleClientIdFromEnvironment, loadGoogleClientId, saveGoogleClientId, clearGoogleClientId } = require("./google-client-id-store");
const { GooglePhotosClient } = require("./google-photos");
const { loadProtection, saveProtection } = require("./protection-store");
const { loadHistory, recordHistory, clearHistory } = require("./history-store");
const { createPreviewStream } = require("./preview-stream");

enableSystemCertificates();
protocol.registerSchemesAsPrivileged([{ scheme: "cleaner-preview", privileges: { standard: true, secure: true, stream: true } }]);

let window;
const preview = createPreviewStream({
  onError: (message) => {
    if (window && !window.isDestroyed()) window.webContents.send("progress", { type: "preview-error", data: { message } });
  },
});
let previewEpoch = 0;
function closePreview() {
  previewEpoch += 1;
  preview.close();
}
const scanPower = createScanPowerGuard(powerSaveBlocker);
const service = new CleanerService({
  protectionStore: {
    load: (driveId) => loadProtection(app.getPath("userData"), driveId),
    save: (driveId, folders) => saveProtection(app.getPath("userData"), driveId, folders),
  },
  historyStore: {
    load: (driveId) => loadHistory(app.getPath("userData"), driveId),
    record: (driveId, entry) => recordHistory(app.getPath("userData"), driveId, entry),
    clear: (driveId) => clearHistory(app.getPath("userData"), driveId),
  },
  createPhotosClient: (clientId, onAuthProgress, clientSecret) => new GooglePhotosClient(clientId, {
    openExternal: (url) => shell.openExternal(url),
    onAuthProgress,
    clientSecret,
  }),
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
  protocol.handle("cleaner-preview", (request) => preview.handle(request));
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

ipcMain.handle("signin", (_event, clientId) => { closePreview(); return service.signIn(clientId); });
ipcMain.handle("load-client-id", () => loadClientId(app.getPath("userData")));
ipcMain.handle("save-client-id", (_event, clientId) => saveClientId(app.getPath("userData"), clientId));
ipcMain.handle("clear-client-id", () => clearClientId(app.getPath("userData")));
ipcMain.handle("cancel-signin", () => service.cancelSignIn());
ipcMain.handle("scan", (_event, scanId) => { closePreview(); return scanPower.run(() => service.scan(scanId)); });
ipcMain.handle("protection", () => service.protection());
ipcMain.handle("set-protection", (_event, id, enabled) => service.setProtection(id, enabled));
ipcMain.handle("history", () => service.history());
ipcMain.handle("clear-history", async () => {
  const result = await dialog.showMessageBox(window, {
    type: "warning", title: "Clear scan history", message: "Remove this account's locally saved scan history?",
    buttons: ["Cancel", "Clear history"], defaultId: 0, cancelId: 0, noLink: true,
  });
  return result.response === 1 ? service.clearHistory() : null;
});
ipcMain.handle("cancel-scan", () => service.cancelScan());
ipcMain.handle("storage", () => service.storage());
ipcMain.handle("delete", (_event, ids, phrase) => { closePreview(); return service.delete(ids, phrase); });
ipcMain.handle("preview-open", async (_event, id) => {
  closePreview();
  const epoch = previewEpoch;
  const file = await service.previewFile(id);
  if (epoch !== previewEpoch) throw new Error("Preview was closed.");
  return preview.open(file);
});
ipcMain.handle("preview-close", () => closePreview());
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
  closePreview();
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
ipcMain.handle("google-client-id-from-environment", () => googleClientIdFromEnvironment());
ipcMain.handle("load-google-client-id", () => loadGoogleClientId(app.getPath("userData")));
ipcMain.handle("save-google-client-id", (_event, clientId) => saveGoogleClientId(app.getPath("userData"), clientId));
ipcMain.handle("clear-google-client-id", () => clearGoogleClientId(app.getPath("userData")));
ipcMain.handle("connect-google-photos", (_event, clientId, clientSecret) => service.connectGooglePhotos(clientId, clientSecret));
ipcMain.handle("cancel-google-photos-signin", () => service.cancelGooglePhotosSignIn());
ipcMain.handle("disconnect-google-photos", () => service.disconnectGooglePhotos());
ipcMain.handle("preview-transfer", (_event, ids, destination) => service.previewTransfer(ids, destination));
ipcMain.handle("transfer", (_event, ids, destination) => service.transfer(ids, destination));
ipcMain.handle("retry-transfer", () => service.retryTransfer());
ipcMain.handle("cancel-transfer", () => service.cancelTransfer());
ipcMain.handle("open-google-cloud-console", () => shell.openExternal("https://console.cloud.google.com/apis/credentials"));

app.on("before-quit", () => {
  closePreview();
  service.cancelScan();
  service.cancelGooglePhotosSignIn();
  service.cancelTransfer();
  scanPower.stop();
});
app.on("window-all-closed", () => app.quit());
