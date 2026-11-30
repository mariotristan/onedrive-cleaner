const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("cleaner", {
  signIn: (clientId) => ipcRenderer.invoke("signin", clientId),
  loadClientId: () => ipcRenderer.invoke("load-client-id"),
  saveClientId: (clientId) => ipcRenderer.invoke("save-client-id", clientId),
  clearClientId: () => ipcRenderer.invoke("clear-client-id"),
  cancelSignIn: () => ipcRenderer.invoke("cancel-signin"),
  scan: (scanId) => ipcRenderer.invoke("scan", scanId),
  cancelScan: () => ipcRenderer.invoke("cancel-scan"),
  storage: () => ipcRenderer.invoke("storage"),
  openFile: (id) => ipcRenderer.invoke("open-file", id),
  saveScan: () => ipcRenderer.invoke("save-scan"),
  loadScan: () => ipcRenderer.invoke("load-scan"),
  saveReport: () => ipcRenderer.invoke("save-report"),
  delete: (ids, phrase) => ipcRenderer.invoke("delete", ids, phrase),
  openSignIn: () => ipcRenderer.invoke("open-signin"),
  openAppRegistrations: () => ipcRenderer.invoke("open-app-registrations"),
  copySignInCode: () => ipcRenderer.invoke("copy-signin-code"),
  onProgress: (callback) => ipcRenderer.on("progress", (_event, message) => callback(message)),
});
