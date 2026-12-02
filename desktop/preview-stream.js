const { randomUUID } = require("node:crypto");

const chunkSize = 8 * 1024 * 1024;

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
    if (!Number.isSafeInteger(bytes) || bytes <= 0 ||
        typeof mimeType !== "string" || !/^video\/[a-z0-9.+-]+$/i.test(mimeType)) {
      throw new Error("This file is not supported for in-app preview. Open it in OneDrive instead.");
    }
    close();
    active = { url: safeUrl, bytes, mimeType, token: randomUUID(), controller: new AbortController() };
    return `cleaner-preview://video/${active.token}`;
  }
  async function handle(request) {
    const session = active;
    let url;
    try { url = new URL(request.url); } catch { return new Response(null, { status: 404 }); }
    if (!session || request.method !== "GET" || url.protocol !== "cleaner-preview:" ||
        url.host !== "video" || url.pathname !== `/${session.token}` || url.search || url.hash) {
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
      return new Response(response.body, {
        status: 206,
        headers: {
          "Content-Type": session.mimeType, "Content-Length": String(end - start + 1),
          "Content-Range": expectedRange, "Accept-Ranges": "bytes", "Cache-Control": "no-store",
        },
      });
    } catch (error) {
      if (!session.controller.signal.aborted && active === session) onError("Video preview could not be loaded. Try again or open the file in OneDrive.");
      return new Response(null, { status: 502 });
    }
  }
  return { open, close, handle };
}

module.exports = { createPreviewStream, validateDownloadUrl };
