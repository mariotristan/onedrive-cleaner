const { createHash, randomBytes, timingSafeEqual } = require("node:crypto");
const { createServer } = require("node:http");

const authorizationEndpoint = "https://accounts.google.com/o/oauth2/v2/auth";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const libraryEndpoint = "https://photoslibrary.googleapis.com/v1";
const uploadEndpoint = `${libraryEndpoint}/uploads`;
const photosScope = "https://www.googleapis.com/auth/photoslibrary.appendonly";
const chunkTarget = 8 * 1024 * 1024;
const maxChunk = 64 * 1024 * 1024;

function validGoogleClientId(value) {
  return typeof value === "string" && /^\d+-[a-z0-9-]+\.apps\.googleusercontent\.com$/i.test(value);
}

function safeCompare(left, right) {
  const first = Buffer.from(left);
  const second = Buffer.from(right);
  return first.length === second.length && timingSafeEqual(first, second);
}

function withTimeout(signal, milliseconds) {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function apiError(operation, status) {
  const retryNote = status === 429 ? " Wait at least 30 seconds before retrying." : "";
  const error = new Error(`Google Photos ${operation} failed (HTTP ${status}).${retryNote}`);
  error.status = status;
  error.uncertain = operation.includes("creation") || operation === "create media item" ? status >= 500 : false;
  error.retryable = (status === 429 || status >= 500) && !error.uncertain;
  return error;
}

function validateUploadUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Google Photos returned an invalid upload address."); }
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      url.hostname !== "photoslibrary.googleapis.com" || !url.pathname.startsWith("/v1/uploads")) {
    throw new Error("Google Photos returned an unsupported upload address.");
  }
  return url.href;
}

async function* readChunks(source, size) {
  let parts = [];
  let length = 0;
  for await (const raw of source) {
    let remaining = Buffer.from(raw);
    while (remaining.length) {
      const take = Math.min(size - length, remaining.length);
      parts.push(remaining.subarray(0, take));
      length += take;
      remaining = remaining.subarray(take);
      if (length === size) {
        yield Buffer.concat(parts, size);
        parts = [];
        length = 0;
      }
    }
  }
  if (length) yield Buffer.concat(parts, length);
}

class GooglePhotosClient {
  constructor(clientId, {
    fetchImpl = fetch, openExternal = async () => {}, onAuthProgress = () => {}, clientSecret = "", now = Date.now,
  } = {}) {
    if (!validGoogleClientId(clientId)) throw new Error("Enter a valid Google OAuth client ID.");
    if (typeof clientSecret !== "string" || clientSecret.length > 4096) {
      throw new Error("The Google OAuth client secret must be text no longer than 4096 characters.");
    }
    this.clientId = clientId;
    this.clientSecret = clientSecret.trim() || null;
    this.fetch = fetchImpl;
    this.openExternal = openExternal;
    this.onAuthProgress = onAuthProgress;
    this.now = now;
    this.accessToken = null;
    this.refreshToken = null;
    this.expiresAt = 0;
  }

  async authorize(signal) {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(32).toString("base64url");
    const server = createServer();
    let callbackTimer;
    let onAbort;
    let callbackSettled = false;
    let resolveCode;
    let rejectCode;
    const codePromise = new Promise((resolve, reject) => {
      resolveCode = resolve;
      rejectCode = reject;
    });
    const finishCallback = (error, code) => {
      if (callbackSettled) return;
      callbackSettled = true;
      if (error) rejectCode(error);
      else resolveCode(code);
    };

    server.on("request", (request, response) => {
      let url;
      try { url = new URL(request.url, "http://127.0.0.1"); } catch {
        response.writeHead(400).end("Invalid callback.");
        return;
      }
      if (request.method !== "GET" || url.pathname !== "/oauth2callback") {
        response.writeHead(404).end("Not found.");
        return;
      }
      if (!safeCompare(url.searchParams.get("state") || "", state)) {
        response.writeHead(400).end("Sign-in state did not match. Return to the app and try again.");
        finishCallback(new Error("Google Photos sign-in response could not be verified."));
        return;
      }
      if (url.searchParams.has("error")) {
        response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" })
          .end("Google Photos access was not authorized. You can close this window.");
        finishCallback(new Error("Google Photos authorization was cancelled."));
        return;
      }
      const code = url.searchParams.get("code");
      if (typeof code !== "string" || !code || code.length > 2048 || /[\x00-\x1f\x7f]/.test(code)) {
        response.writeHead(400).end("The sign-in response did not contain a valid authorization code.");
        finishCallback(new Error("Google Photos returned an invalid authorization code."));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" })
        .end("Authorization received. Return to the app to finish connecting Google Photos.");
      this.onAuthProgress();
      finishCallback(null, code);
    });

    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      signal?.throwIfAborted();
      const address = server.address();
      const redirectUri = `http://127.0.0.1:${address.port}/oauth2callback`;
      const authorizationUrl = new URL(authorizationEndpoint);
      authorizationUrl.search = new URLSearchParams({
        client_id: this.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: photosScope,
        access_type: "offline",
        prompt: "consent",
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString();
      callbackTimer = setTimeout(() => finishCallback(new Error("Google Photos sign-in timed out. Connect again to retry.")), 10 * 60 * 1000);
      onAbort = () => finishCallback(new Error("Google Photos sign-in cancelled."));
      signal?.addEventListener("abort", onAbort, { once: true });
      const code = await Promise.race([
        codePromise,
        this.openExternal(authorizationUrl.href).then(() => codePromise),
      ]);
      signal?.throwIfAborted();
      const tokenRequest = {
        client_id: this.clientId,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      };
      if (this.clientSecret) tokenRequest.client_secret = this.clientSecret;
      const result = await this.tokenRequest(tokenRequest, signal);
      this.setTokens(result);
    } finally {
      clearTimeout(callbackTimer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      if (server.listening) server.close();
    }
  }

  async tokenRequest(values, signal) {
    let response;
    try {
      response = await this.fetch(tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(values),
        redirect: "error",
        signal: withTimeout(signal, 30000),
      });
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      throw new Error("Google sign-in could not reach Google's authorization service. Check the connection and retry.", { cause: error });
    }
    let result;
    try { result = await response.json(); } catch (error) {
      throw new Error("Google sign-in returned an invalid response.", { cause: error });
    }
    if (!response.ok) {
      const code = typeof result?.error === "string" && /^[a-z][a-z0-9_]{0,63}$/i.test(result.error)
        ? ` (${result.error})`
        : "";
      const description = typeof result?.error_description === "string"
        ? result.error_description.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 240)
        : "";
      const detail = description ? `: ${description}` : "";
      const error = new Error(`Google sign-in failed${code} (HTTP ${response.status})${detail}. Check the OAuth client setup and try again.`);
      error.status = response.status;
      throw error;
    }
    return result;
  }

  setTokens(result) {
    if (typeof result?.access_token !== "string" || !result.access_token ||
        !Number.isFinite(Number(result.expires_in)) || Number(result.expires_in) <= 0) {
      throw new Error("Google sign-in did not return valid authorization.");
    }
    this.accessToken = result.access_token;
    if (typeof result.refresh_token === "string" && result.refresh_token) this.refreshToken = result.refresh_token;
    this.expiresAt = this.now() + Math.max(0, Number(result.expires_in) - 60) * 1000;
  }

  async refresh(signal) {
    if (!this.refreshToken) throw new Error("Google Photos authorization expired. Connect again to retry.");
    const tokenRequest = {
      client_id: this.clientId,
      grant_type: "refresh_token",
      refresh_token: this.refreshToken,
    };
    if (this.clientSecret) tokenRequest.client_secret = this.clientSecret;
    this.setTokens(await this.tokenRequest(tokenRequest, signal));
  }

  async request(url, options = {}, operation = "request") {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.hostname !== "photoslibrary.googleapis.com") {
      throw new Error("Refusing to send Google authorization to an unexpected address.");
    }
    const signal = options.signal;
    signal?.throwIfAborted();
    if (!this.accessToken || this.now() >= this.expiresAt) await this.refresh(signal);
    let refreshed = false;
    while (true) {
      signal?.throwIfAborted();
      let response;
      try {
        response = await this.fetch(url, {
          ...options,
          headers: { ...options.headers, Authorization: `Bearer ${this.accessToken}` },
          redirect: "error",
          signal: withTimeout(signal, 5 * 60 * 1000),
        });
      } catch (error) {
        if (signal?.aborted) signal.throwIfAborted();
        const failure = new Error(`Google Photos ${operation} could not reach the service. Check the connection and retry.`, { cause: error });
        failure.retryable = true;
        failure.uncertain = operation.includes("creation") || operation === "create media item";
        throw failure;
      }
      if (response.status === 401 && !refreshed && this.refreshToken) {
        await this.refresh(signal);
        refreshed = true;
        continue;
      }
      if (!response.ok) throw apiError(operation, response.status);
      return response;
    }
  }

  async createAlbum(title, signal) {
    const response = await this.request(`${libraryEndpoint}/albums`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ album: { title } }),
      signal,
    }, "album creation");
    let album;
    try { album = await response.json(); } catch (error) {
      const failure = new Error("Google Photos returned an invalid album response.", { cause: error });
      failure.uncertain = true;
      throw failure;
    }
    if (typeof album.id !== "string" || !album.id) {
      const failure = new Error("Google Photos did not return an album ID.");
      failure.uncertain = true;
      throw failure;
    }
    return album.id;
  }

  async uploadMedia(source, { size, mimeType, onProgress = () => {}, signal } = {}) {
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error("The selected media file has an invalid size.");
    const start = await this.request(uploadEndpoint, {
      method: "POST",
      headers: {
        "Content-Length": "0",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Content-Type": mimeType,
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Raw-Size": String(size),
      },
      signal,
    }, "upload session");
    const uploadUrl = validateUploadUrl(start.headers.get("x-goog-upload-url"));
    const granularity = Number(start.headers.get("x-goog-upload-chunk-granularity"));
    if (!Number.isSafeInteger(granularity) || granularity <= 0 || granularity > maxChunk) {
      throw new Error("Google Photos returned an unsupported upload chunk size.");
    }
    const chunkSize = Math.max(granularity, Math.floor(chunkTarget / granularity) * granularity);
    const iterator = readChunks(source, chunkSize)[Symbol.asyncIterator]();
    let current = await iterator.next();
    if (current.done) throw new Error("OneDrive returned an empty media file.");
    let offset = 0;
    let uploadToken = "";
    while (!current.done) {
      signal?.throwIfAborted();
      const next = await iterator.next();
      const final = next.done;
      const body = current.value;
      if (offset + body.length > size || (final && offset + body.length !== size)) {
        throw new Error("The downloaded file size changed during transfer.");
      }
      const response = await this.request(uploadUrl, {
        method: "POST",
        headers: {
          "Content-Length": String(body.length),
          "X-Goog-Upload-Command": final ? "upload, finalize" : "upload",
          "X-Goog-Upload-Offset": String(offset),
        },
        body,
        signal,
      }, "media upload");
      offset += body.length;
      onProgress({ bytesSent: offset, totalBytes: size });
      if (final) uploadToken = (await response.text()).trim();
      current = next;
    }
    if (!uploadToken) throw new Error("Google Photos did not return an upload token.");
    return uploadToken;
  }

  async createMediaItem(uploadToken, fileName, albumId, signal) {
    const body = {
      newMediaItems: [{ simpleMediaItem: { uploadToken, fileName } }],
      ...(albumId ? { albumId } : {}),
    };
    const response = await this.request(`${libraryEndpoint}/mediaItems:batchCreate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }, "create media item");
    let result;
    try { result = await response.json(); } catch (error) {
      const failure = new Error("Google Photos returned an invalid media-item response.");
      failure.uncertain = true;
      throw failure;
    }
    const created = result.newMediaItemResults?.[0];
    if (created?.status?.code !== undefined && Number(created.status.code) !== 0) {
      const error = new Error("Google Photos did not create the media item.");
      error.status = Number(created.status.code);
      error.uncertain = error.status === 14;
      error.retryable = [8].includes(error.status) && !error.uncertain;
      throw error;
    }
    if (typeof created?.mediaItem?.id !== "string" || !created.mediaItem.id) {
      const error = new Error("Google Photos did not confirm the created media item.");
      error.uncertain = true;
      throw error;
    }
    return { id: created.mediaItem.id, productUrl: created.mediaItem.productUrl || null };
  }

  disconnect() {
    this.accessToken = null;
    this.refreshToken = null;
    this.clientSecret = null;
    this.expiresAt = 0;
  }
}

module.exports = { GooglePhotosClient, validGoogleClientId, validateUploadUrl, readChunks, photosScope };
