const { randomUUID } = require("node:crypto");

const chunkSize = 8 * 1024 * 1024;
const maxImageBytes = 8 * 1024 * 1024;
const imageTypes = /^image\/(?:jpeg|png|gif|webp|avif|bmp)$/i;

class PreviewUnsupportedError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

function validateDownloadUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("OneDrive returned an invalid download address."); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
      (url.hostname !== "my.microsoftpersonalcontent.com" &&
        !/^(?:[a-z0-9-]+\.)+files\.1drv\.com$/.test(url.hostname))) {
    const host = /^[a-z0-9.-]{1,253}$/.test(url.hostname) ? url.hostname : "unrecognized";
    throw new Error(`OneDrive returned an unsupported download address (host: ${host}).`);
  }
  return url.href;
}

function createPreviewStream({ fetchImpl = fetch, onError = () => {} } = {}) {
  let active = null;
  function close() {
    if (active) active.controller.abort();
    active = null;
  }
  function open({ url, bytes, mimeType }) {
    const safeUrl = validateDownloadUrl(url);
    const image = typeof mimeType === "string" && imageTypes.test(mimeType);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) {
      throw new Error("OneDrive returned an invalid preview file size.");
    }
    if (typeof mimeType !== "string" || (!image && !/^video\/[a-z0-9.+-]+$/i.test(mimeType))) {
      throw new PreviewUnsupportedError("format", "This file is not supported for in-app preview. Open it in OneDrive instead.");
    }
    if (image && bytes > maxImageBytes) {
      throw new PreviewUnsupportedError("size", "Images larger than 8 MiB cannot be previewed in the app. Open the file in OneDrive instead.");
    }
    close();
    active = { url: safeUrl, bytes, mimeType, kind: image ? "image" : "video", token: randomUUID(), controller: new AbortController() };
    return `cleaner-preview://${active.kind}/${active.token}`;
  }
  async function handle(request) {
    const session = active;
    let url;
    try { url = new URL(request.url); } catch { return new Response(null, { status: 404 }); }
    if (!session || request.method !== "GET" || url.protocol !== "cleaner-preview:" ||
        url.host !== session.kind || url.pathname !== `/${session.token}` || url.search || url.hash) {
      return new Response(null, { status: 404 });
    }
    const range = request.headers.get("range");
    const match = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : ["", "0", ""];
    if (!match) return new Response(null, { status: 416 });
    const start = Number(match[1]);
    const requestedEnd = match[2] ? Number(match[2]) : session.bytes - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) ||
        start >= session.bytes || requestedEnd < start) return new Response(null, { status: 416 });
    const end = Math.min(requestedEnd, start + chunkSize - 1, session.bytes - 1);
    try {
      const response = await fetchImpl(session.url, {
        method: "GET", headers: { Range: `bytes=${start}-${end}` },
        redirect: "manual", signal: AbortSignal.any([session.controller.signal, AbortSignal.timeout(60000)]),
      });
      if (active !== session || session.controller.signal.aborted) {
        await response.body?.cancel();
        return new Response(null, { status: 410 });
      }
      const expectedRange = `bytes ${start}-${end}/${session.bytes}`;
      if (response.status !== 206 || response.headers.get("content-range") !== expectedRange ||
          Number(response.headers.get("content-length")) !== end - start + 1 || !response.body) {
        await response.body?.cancel();
        throw new Error("Unexpected preview response.");
      }
      const headers = {
        "Content-Type": session.mimeType, "Content-Length": String(end - start + 1),
        "Accept-Ranges": "bytes", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      };
      if (range || session.kind === "video") headers["Content-Range"] = expectedRange;
      let body = response.body;
      if (session.kind === "image") {
        let received = 0;
        const expected = end - start + 1;
        body = body.pipeThrough(new TransformStream({
          transform(chunk, controller) {
            received += chunk.byteLength;
            if (received > expected) throw new Error("Preview response exceeded its declared size.");
            controller.enqueue(chunk);
          },
          flush() {
            if (received !== expected) throw new Error("Preview response ended before its declared size.");
          },
        }));
      }
      return new Response(body, { status: range || session.kind === "video" ? 206 : 200, headers });
    } catch (error) {
      if (!session.controller.signal.aborted && active === session) {
        onError("Preview could not be loaded. Try again or open the file in OneDrive.", `cleaner-preview://${session.kind}/${session.token}`);
      }
      return new Response(null, { status: 502 });
    }
  }
  return { open, close, handle };
}

module.exports = { createPreviewStream, validateDownloadUrl, PreviewUnsupportedError };
