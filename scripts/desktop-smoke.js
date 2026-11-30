const { app, BrowserWindow } = require("electron");

if (process.env.CLEANER_SMOKE_DATA) app.setPath("userData", process.env.CLEANER_SMOKE_DATA);
const timeout = setTimeout(() => {
  console.error("Desktop smoke test timed out.");
  app.exit(1);
}, 30000);

require("../desktop/main");

app.whenReady().then(() => {
  const window = BrowserWindow.getAllWindows()[0];
  if (!window) {
    console.error("Desktop window did not open.");
    app.exit(1);
    return;
  }
  window.webContents.once("did-fail-load", (_event, code, description) => {
    console.error(`Desktop failed to load: ${code} ${description}`);
    app.exit(1);
  });
  window.webContents.once("did-finish-load", async () => {
    try {
      const ready = await window.webContents.executeJavaScript(
        "Boolean(window.cleaner && document.getElementById('signin-form') && document.getElementById('scan-button'))"
      );
      if (!ready) throw new Error("Desktop controls or preload API are missing.");
      console.log("Desktop window and controls loaded.");
      clearTimeout(timeout);
      app.quit();
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
  });
});
