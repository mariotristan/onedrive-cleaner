const { app, BrowserWindow, protocol } = require("electron");
const { createPreviewStream } = require("../desktop/preview-stream");
const path = require("node:path");

if (process.env.CLEANER_SMOKE_DATA) app.setPath("userData", process.env.CLEANER_SMOKE_DATA);
protocol.registerSchemesAsPrivileged([{ scheme: "cleaner-preview", privileges: { standard: true, secure: true, stream: true } }]);
app.disableHardwareAcceleration();
const timeout = setTimeout(() => { console.error("Preview smoke test timed out."); app.exit(1); }, 30000);

app.whenReady().then(async () => {
  let stream;
  protocol.handle("cleaner-preview", (request) => stream.handle(request));
  const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  try {
    await window.loadFile(path.join(__dirname, "preview-smoke.html"));
    const encoded = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const canvas = document.createElement('canvas');
      canvas.width = 32; canvas.height = 32;
      const ctx = canvas.getContext('2d');
      const recorder = new MediaRecorder(canvas.captureStream(12), { mimeType: 'video/webm;codecs=vp8' });
      const chunks = [];
      recorder.ondataavailable = (event) => chunks.push(event.data);
      recorder.onerror = () => reject(new Error('Could not generate test video'));
      recorder.onstop = async () => {
        const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
        resolve(btoa(String.fromCharCode(...bytes)));
      };
      recorder.start();
      let frame = 0;
      const timer = setInterval(() => {
        ctx.fillStyle = frame++ % 2 ? '#f00' : '#00f';
        ctx.fillRect(0, 0, 32, 32);
        if (frame === 12) { clearInterval(timer); recorder.stop(); }
      }, 80);
    })`);
    const bytes = Buffer.concat([Buffer.from(encoded, "base64"), Buffer.alloc(9 * 1024 * 1024)]);
    await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const video = document.createElement('video'); video.muted = true;
      video.src = 'data:video/webm;base64,' + ${JSON.stringify(encoded)};
      video.onerror = () => reject(new Error('Synthetic source failed: ' + video.error?.message));
      video.onplaying = () => resolve(); document.body.append(video); video.play().catch(reject);
    })`);
    stream = createPreviewStream({
      fetchImpl: async (_url, options) => {
        const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range);
        const start = Number(first);
        const end = Number(last);
        return new Response(bytes.subarray(start, end + 1), {
          status: 206,
          headers: { "content-range": `bytes ${start}-${end}/${bytes.length}`, "content-length": String(end - start + 1) },
        });
      },
      onError: (message) => console.error(message),
    });
    const url = stream.open({ url: "https://fixture.files.1drv.com/synthetic", bytes: bytes.length, mimeType: "video/webm" });
    await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const video = document.createElement('video');
      video.muted = true;
      video.src = ${JSON.stringify(url)};
      video.onerror = () => reject(new Error('Synthetic preview could not play: ' + video.error?.code + ' ' + video.error?.message));
      video.onplaying = () => resolve();
      document.body.append(video);
      video.play().catch(reject);
    })`);
    stream.close();
    const imageBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==", "base64");
    const imageStream = createPreviewStream({
      fetchImpl: async (_url, options) => {
        if (options.headers.Range !== `bytes=0-${imageBytes.length - 1}`) throw new Error("Unexpected image range.");
        return new Response(imageBytes, {
          status: 206, headers: { "content-range": `bytes 0-${imageBytes.length - 1}/${imageBytes.length}`, "content-length": String(imageBytes.length) },
        });
      },
    });
    stream = imageStream;
    const imageUrl = stream.open({ url: "https://fixture.files.1drv.com/synthetic", bytes: imageBytes.length, mimeType: "image/png" });
    await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const image = document.createElement('img');
      image.onload = () => image.naturalWidth === 1 ? resolve() : reject(new Error('Unexpected image dimensions'));
      image.onerror = () => reject(new Error('Synthetic preview image did not load'));
      image.src = ${JSON.stringify(imageUrl)};
      document.body.append(image);
    })`);
    stream.close();
    console.log("Synthetic image loaded through the preview protocol.");
    console.log("Synthetic video played through the preview protocol.");
    clearTimeout(timeout);
    app.quit();
  } catch (error) {
    console.error(error);
    clearTimeout(timeout);
    app.exit(1);
  }
});
