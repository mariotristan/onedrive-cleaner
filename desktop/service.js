const { GraphClient, scan } = require("../onedrive-sizes");
const { validClientId } = require("./client-id-store");
const { GooglePhotosClient, validGoogleClientId } = require("./google-photos");
const { validateDownloadUrl } = require("./preview-stream");

const graph = "https://graph.microsoft.com/v1.0";
const googlePhotoExtensions = new Set([".avif", ".bmp", ".gif", ".heic", ".ico", ".jpg", ".jpeg", ".png", ".tif", ".tiff", ".webp"]);
const googleVideoExtensions = new Set([".3g2", ".3gp", ".asf", ".avi", ".divx", ".m2t", ".m2ts", ".m4v", ".mkv", ".mmv", ".mod", ".mov", ".mp4", ".mpg", ".mts", ".tod", ".wmv"]);
const googlePhotoTypes = {
  ".avif": "image/avif", ".bmp": "image/bmp", ".gif": "image/gif", ".heic": "image/heic", ".ico": "image/x-icon",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".tif": "image/tiff", ".tiff": "image/tiff", ".webp": "image/webp",
  ".3g2": "video/3gpp2", ".3gp": "video/3gpp", ".asf": "video/x-ms-asf", ".avi": "video/x-msvideo",
  ".divx": "video/divx", ".m2t": "video/mp2t", ".m2ts": "video/mp2t", ".m4v": "video/x-m4v", ".mkv": "video/x-matroska",
  ".mmv": "video/x-mmvideo", ".mod": "video/mpeg", ".mov": "video/quicktime", ".mp4": "video/mp4",
  ".mpg": "video/mpeg", ".mts": "video/mp2t", ".tod": "video/mp2t", ".wmv": "video/x-ms-wmv",
};
const maxGooglePhotoBytes = 200 * 1024 * 1024;
const maxGoogleVideoBytes = 20 * 1024 * 1024 * 1024;

function googlePhotosMedia(row) {
  const fileName = row.path.split("/").pop();
  const dot = fileName.lastIndexOf(".");
  const extension = dot > 0 ? fileName.slice(dot).toLowerCase() : "";
  const isPhoto = googlePhotoExtensions.has(extension);
  const isVideo = googleVideoExtensions.has(extension);
  if (!isPhoto && !isVideo) return { reason: "Google Photos does not support this file type." };
  const maximum = isPhoto ? maxGooglePhotoBytes : maxGoogleVideoBytes;
  if (row.bytes <= 0) return { reason: "Google Photos cannot accept an empty media file." };
  if (row.bytes > maximum) return { reason: `File exceeds the Google Photos ${isPhoto ? "200 MB photo" : "20 GB video"} limit.` };
  return { fileName, mimeType: googlePhotoTypes[extension], kind: isPhoto ? "photo" : "video" };
}

function validatePhotosDestination(destination) {
  if (destination?.type === "library") return { type: "library" };
  if (destination?.type === "album" && typeof destination.title === "string") {
    const title = destination.title.trim();
    if (title && title.length <= 500 && !/[\x00-\x1f\x7f]/.test(title)) return { type: "album", title };
  }
  throw new Error("Choose the Google Photos library or enter a new album title of 1–500 characters.");
}

function validETag(tag) {
  return typeof tag === "string" && /^"[^"\r\n]+"$/.test(tag);
}

function matchesScannedFile(row, current) {
  return current.id === row.id && current.file && !current.folder && !current.package && !current.remoteItem && !current.deleted &&
    current.eTag === row.eTag && current.parentReference?.id === row.parentRefId &&
    current.size === row.bytes && current.name === row.path.split("/").pop();
}

function validateSnapshot(snapshot) {
  if (!snapshot || snapshot.version !== 1 || typeof snapshot.driveId !== "string" || !snapshot.driveId ||
      typeof snapshot.createdAt !== "string" || !Number.isFinite(Date.parse(snapshot.createdAt)) || !Array.isArray(snapshot.files)) {
    throw new Error("Invalid saved scan format.");
  }
  const ids = new Set();
  const files = snapshot.files.map((file) => {
    if (!file || typeof file.id !== "string" || !file.id || ids.has(file.id) ||
        typeof file.path !== "string" || !file.path.startsWith("/") || file.path.endsWith("/") ||
        !Number.isSafeInteger(file.bytes) || file.bytes < 0 || typeof file.isVideo !== "boolean" ||
        !(file.sha1 === undefined || (typeof file.sha1 === "string" && /^[0-9a-f]{40}$/i.test(file.sha1))) ||
        !(file.eTag === null || validETag(file.eTag)) ||
        !(file.parentRefId === null || (typeof file.parentRefId === "string" && file.parentRefId.length > 0)) ||
        !(file.modifiedAt === null || (typeof file.modifiedAt === "string" && Number.isFinite(Date.parse(file.modifiedAt))))) {
      throw new Error("Invalid file in saved scan.");
    }
    ids.add(file.id);
    return { id: file.id, path: file.path, bytes: file.bytes, type: "File", isVideo: file.isVideo, eTag: file.eTag, modifiedAt: file.modifiedAt, parentRefId: file.parentRefId, ...(file.sha1 ? { sha1: file.sha1.toLowerCase() } : {}) };
  });
  return { version: 1, driveId: snapshot.driveId, createdAt: snapshot.createdAt, files };
}

function validateOneDriveUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("OneDrive returned an invalid file link."); }
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !["onedrive.live.com", "1drv.ms"].includes(url.hostname)) {
    throw new Error("OneDrive returned an unexpected file link.");
  }
  return url.href;
}

function validateVerificationUri(uri) {
  let url;
  try {
    url = new URL(uri);
  } catch {
    throw new Error("Microsoft returned an invalid sign-in address.");
  }
  const allowed = {
    "microsoft.com": ["/link", "/devicelogin"],
    "www.microsoft.com": ["/link", "/devicelogin"],
    "login.microsoftonline.com": ["/common/oauth2/deviceauth"],
    "login.live.com": ["/oauth20_remoteconnect.srf"],
  };
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !Object.hasOwn(allowed, url.hostname) || !allowed[url.hostname].includes(url.pathname) ||
      url.search || url.hash) {
    throw new Error("Microsoft returned an unexpected sign-in address.");
  }
  return url.href;
}

class CleanerService {
  constructor({
    emit, confirm, protectionStore = null, historyStore = null,
    createClient = (id, onSignIn) => new GraphClient(id, true, onSignIn),
    createPhotosClient = (id) => new GooglePhotosClient(id),
    downloadFile = (url, signal) => fetch(url, { method: "GET", redirect: "manual", signal }),
    scanDrive = scan,
  }) {
    this.emit = emit;
    this.confirm = confirm;
    this.createClient = createClient;
    this.createPhotosClient = createPhotosClient;
    this.downloadFile = downloadFile;
    this.scanDrive = scanDrive;
    this.protectionStore = protectionStore;
    this.historyStore = historyStore;
    this.historyError = null;
    this.protectedFolders = [];
    this.scanFolders = [];
    this.client = null;
    this.videos = new Map();
    this.busy = false;
    this.signInController = null;
    this.scanController = null;
    this.verification = null;
    this.driveId = null;
    this.scanCreatedAt = null;
    this.lastReport = null;
    this.photosClient = null;
    this.photosSignInController = null;
    this.transferController = null;
    this.lastTransfer = null;
  }

  async run(work) {
    if (this.busy) throw new Error("Another operation is already in progress.");
    this.busy = true;
    try {
      return await work();
    } finally {
      this.busy = false;
    }
  }

  async signIn(clientId) {
    return this.run(async () => {
      this.client = null;
      this.videos.clear();
      this.verification = null;
      this.driveId = null;
      this.scanCreatedAt = null;
      this.lastReport = null;
      this.lastTransfer = null;
      this.protectedFolders = [];
      this.scanFolders = [];
      this.historyError = null;
      if (!validClientId(clientId)) {
        throw new Error("Enter a valid application (client) ID.");
      }
      const controller = new AbortController();
      this.signInController = controller;
      let expiryTimer;
      let expired = false;
      const client = this.createClient(clientId, (message, flow) => {
        const verificationUri = validateVerificationUri(flow?.verificationUri);
        const userCode = flow?.userCode;
        if (typeof userCode !== "string" || !userCode.trim() || userCode.length > 128 || /[\x00-\x1f\x7f]/.test(userCode)) {
          throw new Error("Microsoft returned an invalid sign-in code.");
        }
        const expiresAt = flow?.expiresAt;
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
          throw new Error("Sign-in code expired. Connect again for a new code.");
        }
        this.verification = { uri: verificationUri, code: userCode, expiresAt };
        expiryTimer = setTimeout(() => {
          expired = true;
          this.verification = null;
          controller.abort();
        }, expiresAt - Date.now());
        this.emit("signin", { message, userCode, expiresAt });
      });
      try {
        await client.signIn(controller.signal);
        controller.signal.throwIfAborted();
        this.client = client;
      } catch (error) {
        if (expired) throw new Error("Sign-in code expired. Connect again for a new code.");
        throw error;
      } finally {
        clearTimeout(expiryTimer);
        this.verification = null;
        this.signInController = null;
      }
    });
  }

  cancelSignIn() {
    if (this.signInController) {
      this.verification = null;
      this.signInController.abort();
    }
  }

  async connectGooglePhotos(clientId, clientSecret = "") {
    return this.run(async () => {
      if (!validGoogleClientId(clientId)) throw new Error("Enter a valid Google OAuth client ID.");
      if (typeof clientSecret !== "string" || clientSecret.length > 4096) {
        throw new Error("The Google OAuth client secret must be text no longer than 4096 characters.");
      }
      this.photosClient?.disconnect();
      this.photosClient = null;
      this.lastTransfer = null;
      const controller = new AbortController();
      this.photosSignInController = controller;
      const client = this.createPhotosClient(clientId, () => {
        this.emit?.("google-photos-auth", { phase: "token-exchange" });
      }, clientSecret.trim());
      try {
        await client.authorize(controller.signal);
        controller.signal.throwIfAborted();
        this.photosClient = client;
      } finally {
        this.photosSignInController = null;
      }
    });
  }

  cancelGooglePhotosSignIn() {
    this.photosSignInController?.abort();
  }

  disconnectGooglePhotos() {
    this.photosClient?.disconnect();
    this.photosClient = null;
    this.lastTransfer = null;
  }

  previewTransfer(ids, destination) {
    if (!this.client) throw new Error("Connect OneDrive before transferring files.");
    if (!this.photosClient) throw new Error("Connect Google Photos before transferring files.");
    if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string" || !this.videos.has(id)) ||
        new Set(ids).size !== ids.length) {
      throw new Error("Select valid files from the latest OneDrive scan.");
    }
    const target = validatePhotosDestination(destination);
    const files = [];
    const skipped = [];
    for (const id of ids) {
      const row = this.videos.get(id);
      const media = googlePhotosMedia(row);
      if (media.reason) skipped.push({ id, path: row.path, reason: media.reason });
      else files.push({ id, path: row.path, bytes: row.bytes, fileName: media.fileName, mimeType: media.mimeType });
    }
    return { ids: [...ids], destination: target, files, skipped };
  }

  async transfer(ids, destination) {
    return this.run(async () => {
      const preview = this.previewTransfer(ids, destination);
      const report = { createdAt: new Date().toISOString(), destination: preview.destination, uploaded: [], skipped: [...preview.skipped], failed: [] };
      const transfer = { destination: preview.destination, albumId: null, report };
      this.lastTransfer = transfer;
      if (preview.files.length && preview.destination.type === "album") {
        try {
          transfer.albumId = await this.photosClient.createAlbum(preview.destination.title);
        } catch (error) {
          for (const file of preview.files) {
            report.failed.push({ id: file.id, path: file.path, reason: error.message, retryable: error.retryable !== false && !error.uncertain });
          }
          return report;
        }
      }
      await this.processTransfer(preview.files, transfer);
      return report;
    });
  }

  async retryTransfer() {
    return this.run(async () => {
      if (!this.lastTransfer || !this.photosClient) throw new Error("There are no Google Photos transfer failures to retry.");
      const ids = this.lastTransfer.report.failed.filter((item) => item.retryable).map((item) => item.id);
      if (!ids.length) throw new Error("There are no safely retryable Google Photos transfer failures.");
      const preview = this.previewTransfer(ids, this.lastTransfer.destination);
      const retryIds = new Set(ids);
      this.lastTransfer.report.failed = this.lastTransfer.report.failed.filter((item) => !retryIds.has(item.id));
      this.lastTransfer.report.skipped.push(...preview.skipped);
      await this.processTransfer(preview.files, this.lastTransfer);
      return this.lastTransfer.report;
    });
  }

  async processTransfer(files, transfer) {
    const controller = new AbortController();
    this.transferController = controller;
    try {
      for (let index = 0; index < files.length; index += 1) {
        const row = this.videos.get(files[index].id);
        const file = files[index];
        this.emit("transfer", { phase: "checking", completed: index, total: files.length, path: file.path });
        try {
          const current = await this.client.get(
            `${graph}/me/drive/items/${encodeURIComponent(row.id)}?$select=id,name,size,file,folder,package,remoteItem,deleted,eTag,parentReference,@microsoft.graph.downloadUrl`,
            controller.signal,
          );
          if (!matchesScannedFile(row, current)) {
            transfer.report.skipped.push({ id: row.id, path: row.path, reason: "File changed since the scan; rescan to review it." });
            continue;
          }
          const liveMedia = googlePhotosMedia({ ...row, bytes: current.size });
          if (liveMedia.reason) {
            transfer.report.skipped.push({ id: row.id, path: row.path, reason: liveMedia.reason });
            continue;
          }
          const downloadUrlValue = current["@microsoft.graph.downloadUrl"] ??
            await this.client.getDownloadUrl(row.id, controller.signal);
          const downloadUrl = validateDownloadUrl(downloadUrlValue);
          let response;
          try {
            response = await this.downloadFile(downloadUrl, controller.signal);
          } catch (error) {
            if (controller.signal.aborted) controller.signal.throwIfAborted();
            throw new Error("Could not download the file from OneDrive. Check the connection and retry.", { cause: error });
          }
          if (response.status !== 200 || !response.body) {
            await response.body?.cancel();
            throw new Error(`OneDrive file download failed (HTTP ${response.status}).`);
          }
          const contentLength = response.headers.get("content-length");
          if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) !== row.bytes)) {
            await response.body.cancel();
            throw new Error("The OneDrive download size did not match the scanned file.");
          }
          this.emit("transfer", { phase: "uploading", completed: index, total: files.length, bytesSent: 0, totalBytes: row.bytes, path: row.path });
          const uploadToken = await this.photosClient.uploadMedia(response.body, {
            size: row.bytes,
            mimeType: liveMedia.mimeType,
            signal: controller.signal,
            onProgress: ({ bytesSent, totalBytes }) => this.emit("transfer", {
              phase: "uploading", completed: index, total: files.length, bytesSent, totalBytes, path: row.path,
            }),
          });
          const created = await this.photosClient.createMediaItem(uploadToken, liveMedia.fileName, transfer.albumId, controller.signal);
          transfer.report.uploaded.push({
            id: row.id,
            path: row.path,
            bytes: row.bytes,
            mediaItemId: created.id,
            verification: "provider-accepted",
          });
          this.emit("transfer", { phase: "uploaded", completed: index + 1, total: files.length, path: row.path });
        } catch (error) {
          transfer.report.failed.push({
            id: row.id,
            path: row.path,
            reason: error.message,
            retryable: error.retryable !== false && !error.uncertain,
          });
          this.emit("transfer", { phase: "failed", completed: index + 1, total: files.length, path: row.path });
          if (controller.signal.aborted) {
            for (const pending of files.slice(index + 1)) {
              transfer.report.skipped.push({ id: pending.id, path: pending.path, reason: "Not attempted after transfer cancellation." });
            }
            break;
          }
        }
      }
    } finally {
      this.transferController = null;
    }
  }

  cancelTransfer() {
    this.transferController?.abort();
  }

  verificationUri() {
    if (!this.verification || this.verification.expiresAt <= Date.now()) {
      throw new Error("No active sign-in code. Connect again for a new code.");
    }
    return this.verification.uri;
  }

  deviceCode() {
    if (!this.verification || this.verification.expiresAt <= Date.now()) {
      throw new Error("No active sign-in code. Connect again for a new code.");
    }
    return this.verification.code;
  }

  async getStorage(signal) {
    const drive = await this.client.get(`${graph}/me/drive?$select=id,quota`, signal);
    if (typeof drive.id !== "string" || !drive.id) throw new Error("OneDrive did not return a drive ID.");
    const quota = drive.quota;
    const valid = quota && Number.isSafeInteger(quota.used) && quota.used >= 0 &&
      Number.isSafeInteger(quota.total) && quota.total > 0;
    return { driveId: drive.id, quota: valid ? { used: quota.used, total: quota.total } : null };
  }

  async storage() {
    return this.run(async () => {
      if (!this.client) throw new Error("Sign in before checking storage.");
      return this.getStorage();
    });
  }

  async scan(scanId) {
    return this.run(async () => {
      if (!this.client) throw new Error("Sign in before scanning.");
      this.videos.clear();
      this.driveId = null;
      this.scanCreatedAt = null;
      this.lastReport = null;
      this.protectedFolders = [];
      this.scanFolders = [];
      const controller = new AbortController();
      this.scanController = controller;
      try {
        this.emit("scan", { phase: "storage", ...(scanId === undefined ? {} : { scanId }) });
        const storage = await this.getStorage(controller.signal);
        controller.signal.throwIfAborted();
        this.emit("storage", { quota: storage.quota, scanId });
        const rows = await this.scanDrive(this.client, (state, phase) => {
          if (!controller.signal.aborted) this.emit("scan", { ...state, phase, ...(scanId === undefined ? {} : { scanId }) });
        }, controller.signal);
        controller.signal.throwIfAborted();
        const videos = rows.filter((row) => row.type === "File");
        const protectedFolders = this.protectionStore ? await this.protectionStore.load(storage.driveId) : [];
        controller.signal.throwIfAborted();
        this.videos = new Map(videos.map((row) => [row.id, row]));
        this.scanFolders = rows.filter((row) => row.type === "Folder" || row.type === "Package").map(({ id, path }) => ({ id, path }));
        this.protectedFolders = protectedFolders;
        this.historyError = null;
        this.driveId = storage.driveId;
        this.scanCreatedAt = new Date().toISOString();
        this.historyError = null;
        if (this.historyStore) {
          try {
            await this.historyStore.record(storage.driveId, {
              createdAt: this.scanCreatedAt, fileCount: videos.length,
              totalBytes: videos.reduce((sum, file) => sum + BigInt(file.bytes), 0n).toString(),
              quotaUsed: storage.quota?.used ?? null,
            });
          } catch (error) {
            this.historyError = `Could not save scan history: ${error.message}`;
          }
        }
        controller.signal.throwIfAborted();
        return videos;
      } catch (error) {
        if (controller.signal.aborted) {
          this.videos.clear();
          this.driveId = null;
          this.scanCreatedAt = null;
          this.protectedFolders = [];
          this.scanFolders = [];
          throw new Error("Scan cancelled.");
        }
        throw error;
      } finally {
        this.scanController = null;
      }
    });
  }

  cancelScan() {
    this.scanController?.abort();
  }

  snapshot() {
    if (!this.client || !this.driveId || !this.scanCreatedAt || this.busy) throw new Error("Complete a scan before saving it.");
    return validateSnapshot({
      version: 1, driveId: this.driveId, createdAt: this.scanCreatedAt,
      files: [...this.videos.values()].map(({ id, path, bytes, isVideo, eTag, modifiedAt, parentRefId, sha1 }) => ({
        id, path, bytes, isVideo, eTag: validETag(eTag) ? eTag : null, modifiedAt: modifiedAt || null, parentRefId: parentRefId || null,
        ...(sha1 ? { sha1 } : {}),
      })),
    });
  }

  async loadSnapshot(data) {
    return this.run(async () => {
      if (!this.client) throw new Error("Sign in before opening a saved scan.");
      const snapshot = validateSnapshot(data);
      const storage = await this.getStorage();
      if (snapshot.driveId !== storage.driveId) throw new Error("This saved scan belongs to a different OneDrive account.");
      const protectedFolders = this.protectionStore ? await this.protectionStore.load(storage.driveId) : [];
      this.videos = new Map(snapshot.files.map((file) => [file.id, file]));
      this.scanFolders = [];
      this.protectedFolders = protectedFolders;
      this.driveId = storage.driveId;
      this.scanCreatedAt = snapshot.createdAt;
      this.lastReport = null;
      this.emit("storage", { quota: storage.quota });
      return { files: snapshot.files, createdAt: snapshot.createdAt };
    });
  }

  async fileUrl(id) {
    return this.run(async () => {
      if (!this.client || !this.videos.has(id)) throw new Error("Select a file from the current scan.");
      const file = await this.client.get(`${graph}/me/drive/items/${encodeURIComponent(id)}?$select=id,file,folder,package,remoteItem,deleted,webUrl`);
      if (file.id !== id || !file.file || file.folder || file.package || file.remoteItem || file.deleted) throw new Error("The file is no longer available for inspection.");
      return validateOneDriveUrl(file.webUrl);
    });
  }

  async previewFile(id) {
    const row = this.videos.get(id);
    const client = this.client;
    const extension = row?.path.split(".").pop().toLowerCase();
    const imageTypes = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp" };
    const unsupportedImages = new Set(["heic", "heif", "tif", "tiff", "raw"]);
    if (this.busy) throw new Error("Another operation is already in progress.");
    if (!client || !row || (!row.isVideo && !Object.hasOwn(imageTypes, extension) && !unsupportedImages.has(extension))) {
      throw new Error("Select a supported image or video from the current scan.");
    }
    if (!row.isVideo && unsupportedImages.has(extension)) return { unsupported: "format" };
    const item = await client.get(`${graph}/me/drive/items/${encodeURIComponent(id)}?$select=id,size,file,folder,package,remoteItem,deleted,@microsoft.graph.downloadUrl`);
    if (client !== this.client || this.videos.get(id) !== row) throw new Error("The scan changed while opening the preview.");
    if (item.id !== id || !item.file || item.folder || item.package || item.remoteItem || item.deleted) {
      throw new Error("The file is no longer available for preview.");
    }
    const fallback = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/mp4", webm: "video/webm", ogv: "video/ogg" };
    const mimeType = row.isVideo
      ? (/^video\/[a-z0-9.+-]+$/i.test(item.file.mimeType || "") ? item.file.mimeType : fallback[extension])
      : imageTypes[extension];
    const annotation = item["@microsoft.graph.downloadUrl"];
    const url = annotation == null || (typeof annotation === "string" && !annotation.trim())
      ? await client.getDownloadUrl(id)
      : annotation;
    if (client !== this.client || this.videos.get(id) !== row) throw new Error("The scan changed while opening the preview.");
    return { url: validateDownloadUrl(url), bytes: item.size, mimeType };
  }

  protection() {
    if (!this.client || !this.driveId || this.busy) throw new Error("Complete a scan before managing protected folders.");
    return { available: this.scanFolders, protected: this.protectedFolders };
  }

  async history() {
    if (!this.client || !this.driveId || this.busy || !this.historyStore) throw new Error("Complete a scan before viewing history.");
    return { entries: await this.historyStore.load(this.driveId), error: this.historyError };
  }

  async clearHistory() {
    return this.run(async () => {
      if (!this.client || !this.driveId || !this.historyStore) throw new Error("Complete a scan before clearing history.");
      await this.historyStore.clear(this.driveId);
      this.historyError = null;
      return { entries: [], error: null };
    });
  }

  async setProtection(id, enabled) {
    return this.run(async () => {
      if (!this.client || !this.driveId || !this.protectionStore) throw new Error("Complete a scan before managing protected folders.");
      if (typeof id !== "string" || typeof enabled !== "boolean") throw new Error("Invalid protected folder.");
      this.protectedFolders = await this.protectionStore.load(this.driveId);
      let next;
      if (enabled) {
        const folder = this.scanFolders.find((entry) => entry.id === id);
        if (!folder) throw new Error("Select a folder from the current scan.");
        next = [...this.protectedFolders.filter((entry) => entry.id !== id), folder];
      } else {
        if (!this.protectedFolders.some((entry) => entry.id === id)) throw new Error("Folder is not protected.");
        next = this.protectedFolders.filter((entry) => entry.id !== id);
      }
      await this.protectionStore.save(this.driveId, next);
      this.protectedFolders = next;
      return { available: this.scanFolders, protected: next };
    });
  }

  async isProtected(parentId) {
    if (!this.protectedFolders.length) return false;
    const protectedIds = new Set(this.protectedFolders.map((folder) => folder.id));
    const visited = new Set();
    let id = parentId;
    while (id && visited.size < 1000) {
      if (protectedIds.has(id)) return true;
      if (visited.has(id)) throw new Error("Could not verify folder ancestry; scan again.");
      visited.add(id);
      const folder = await this.client.get(`${graph}/me/drive/items/${encodeURIComponent(id)}?$select=id,folder,package,root,parentReference,remoteItem,deleted`);
      if (folder.id !== id || (!folder.folder && !folder.package && !folder.root) || folder.remoteItem || folder.deleted) {
        throw new Error("Could not verify folder ancestry; scan again.");
      }
      if (folder.root) return false;
      id = folder.parentReference?.id;
    }
    throw new Error("Could not verify folder ancestry; scan again.");
  }

  async delete(ids, phrase) {
    return this.run(async () => {
      if (!this.client) throw new Error("Sign in before deleting.");
      if (phrase !== "DELETE") throw new Error("Type DELETE exactly to confirm.");
      if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string" || !this.videos.has(id)) || new Set(ids).size !== ids.length) {
        throw new Error("Select valid files from the latest scan.");
      }
      if (this.protectionStore) this.protectedFolders = await this.protectionStore.load(this.driveId);
      const selected = ids.map((id) => this.videos.get(id));
      const report = { createdAt: new Date().toISOString(), deleted: [], failed: [], skipped: [] };
      this.lastReport = report;
      const eligible = [];
      for (let index = 0; index < selected.length; index += 1) {
        const row = selected[index];
        this.emit("deletion", { phase: "checking", completed: index, total: selected.length, path: row.path });
        if (!validETag(row.eTag) || !row.parentRefId) {
          report.skipped.push({ path: row.path, reason: "Version or parent information unavailable; rescan before deleting." });
          continue;
        }
        try {
          const current = await this.client.get(`${graph}/me/drive/items/${encodeURIComponent(row.id)}?$select=id,name,size,file,folder,package,remoteItem,deleted,eTag,parentReference`);
          if (!matchesScannedFile(row, current)) {
            report.skipped.push({ path: row.path, reason: "File changed since the scan; rescan to review it." });
          } else if (await this.isProtected(current.parentReference.id)) {
            report.skipped.push({ path: row.path, reason: "File is inside a protected folder." });
          } else {
            eligible.push(row);
          }
        } catch (error) {
          if (error.status === 404) {
            report.skipped.push({ path: row.path, reason: "File no longer exists." });
            continue;
          }
          report.failed.push({ path: row.path, reason: `Could not verify: ${error.message}` });
          for (const pending of [...eligible, ...selected.slice(index + 1)]) report.skipped.push({ path: pending.path, reason: "Not deleted because verification failed." });
          this.videos.clear();
          this.driveId = null;
          this.scanCreatedAt = null;
          return { cancelled: false, deleted: 0, invalidated: true, report };
        }
      }
      if (!eligible.length) return { cancelled: false, deleted: 0, report };
      const bytes = eligible.reduce((sum, row) => sum + BigInt(row.bytes), 0n).toString();
      if (!await this.confirm(eligible.length, bytes, report.skipped.length)) {
        for (const row of eligible) report.skipped.push({ path: row.path, reason: "Deletion cancelled." });
        return { cancelled: true, deleted: 0, report };
      }
      let deleted = 0;
      if (this.protectionStore) this.protectedFolders = await this.protectionStore.load(this.driveId);
      for (let index = 0; index < eligible.length; index += 1) {
        const row = eligible[index];
        this.emit("deletion", { phase: "deleting", completed: deleted, total: eligible.length, path: row.path });
        try {
          if (this.protectedFolders.length) {
            const current = await this.client.get(`${graph}/me/drive/items/${encodeURIComponent(row.id)}?$select=id,name,size,file,folder,package,remoteItem,deleted,eTag,parentReference`);
            if (!matchesScannedFile(row, current)) {
              report.skipped.push({ path: row.path, reason: "File changed since the scan; rescan to review it." });
              continue;
            }
            if (await this.isProtected(current.parentReference.id)) {
              report.skipped.push({ path: row.path, reason: "File is inside a protected folder." });
              continue;
            }
          }
          await this.client.delete(row.id, row.eTag);
        } catch (error) {
          report.failed.push({ path: row.path, reason: `Deletion failed; its state may be uncertain: ${error.message}` });
          for (const pending of eligible.slice(index + 1)) report.skipped.push({ path: pending.path, reason: "Not attempted after a deletion failure." });
          this.videos.clear();
          this.driveId = null;
          this.scanCreatedAt = null;
          return { cancelled: false, deleted, invalidated: true, report };
        }
        deleted += 1;
        report.deleted.push({ path: row.path, bytes: row.bytes });
        this.videos.delete(row.id);
        this.emit("deletion", { phase: "deleted", completed: deleted, total: eligible.length, id: row.id, path: row.path });
      }
      return { cancelled: false, deleted, report };
    });
  }
}

module.exports = { CleanerService, validateSnapshot, validateOneDriveUrl };
