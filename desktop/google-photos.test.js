const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { Readable } = require("node:stream");
const {
  GooglePhotosClient, validGoogleClientId, validateUploadUrl, photosScope,
} = require("./google-photos");

const clientId = "123456789-test.apps.googleusercontent.com";
const uploadEndpoint = "https://photoslibrary.googleapis.com/v1/uploads";
const mediaEndpoint = "https://photoslibrary.googleapis.com/v1/mediaItems:batchCreate";

function activeClient(fetchImpl) {
  const client = new GooglePhotosClient(clientId, { fetchImpl });
  client.accessToken = "access-token";
  client.refreshToken = "refresh-token";
  client.expiresAt = Date.now() + 60_000;
  return client;
}

test("Google Photos desktop sign-in uses loopback PKCE and only append-only access", async () => {
  let authorization;
  let callbackMessage = "";
  let authProgress = 0;
  let browserResponse;
  const client = new GooglePhotosClient(clientId, {
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://oauth2.googleapis.com/token");
      assert.equal(options.body.get("grant_type"), "authorization_code");
      assert.equal(options.body.get("client_id"), clientId);
      assert.equal(options.body.get("code"), "test-code");
      assert.ok(options.body.get("code_verifier"));
      assert.equal(options.body.has("client_secret"), false);
      return new Response(JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    },
    onAuthProgress: () => { authProgress += 1; },
    openExternal: async (url) => {
      authorization = new URL(url);
      const callback = new URL(authorization.searchParams.get("redirect_uri"));
      callback.searchParams.set("state", authorization.searchParams.get("state"));
      callback.searchParams.set("code", "test-code");
      browserResponse = new Promise((resolve, reject) => {
        http.get(callback, (response) => {
          response.setEncoding("utf8");
          response.on("data", (chunk) => { callbackMessage += chunk; });
          response.once("end", resolve);
          response.resume();
        }).once("error", reject);
      });
      await browserResponse;
    },
  });
  await client.authorize();
  await browserResponse;
  assert.equal(authorization.searchParams.get("scope"), photosScope);
  assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
  assert.match(authorization.searchParams.get("code_challenge"), /^[A-Za-z0-9_-]+$/);
  assert.equal(new URL(authorization.searchParams.get("redirect_uri")).hostname, "127.0.0.1");
  assert.equal(client.accessToken, "access");
  assert.equal(client.refreshToken, "refresh");
  assert.match(callbackMessage, /Authorization received.*finish connecting/);
  assert.doesNotMatch(callbackMessage, /Google Photos connected/);
  assert.equal(authProgress, 1);
});

test("Google OAuth desktop client secret is optional and used only when supplied", async () => {
  const requests = [];
  const client = new GooglePhotosClient(clientId, {
    clientSecret: "test-client-secret",
    fetchImpl: async (_url, options) => {
      requests.push(options.body);
      return new Response(JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    },
    openExternal: async (url) => {
      const authorization = new URL(url);
      const callback = new URL(authorization.searchParams.get("redirect_uri"));
      callback.searchParams.set("state", authorization.searchParams.get("state"));
      callback.searchParams.set("code", "test-code");
      await new Promise((resolve, reject) => {
        http.get(callback, (response) => {
          response.resume();
          response.once("end", resolve);
        }).once("error", reject);
      });
    },
  });
  await client.authorize();
  assert.equal(requests[0].get("client_secret"), "test-client-secret");
  await client.refresh();
  assert.equal(requests[1].get("client_secret"), "test-client-secret");
  client.disconnect();
  assert.equal(client.clientSecret, null);
});

test("Google Photos authorization rejects mismatched state, denial and malformed callbacks", async () => {
  for (const scenario of [
    { mutate: (callback) => callback.searchParams.set("state", "wrong"), message: /could not be verified/ },
    { mutate: (callback) => callback.searchParams.set("error", "access_denied"), message: /cancelled/ },
    { mutate: (callback) => callback.searchParams.set("code", ""), message: /invalid authorization code/ },
  ]) {
    const client = new GooglePhotosClient(clientId, {
      fetchImpl: async () => assert.fail("Authorization errors must not exchange a token."),
      openExternal: async (url) => {
        const authorization = new URL(url);
        const callback = new URL(authorization.searchParams.get("redirect_uri"));
        callback.searchParams.set("state", authorization.searchParams.get("state"));
        callback.searchParams.set("code", "test-code");
        scenario.mutate(callback);
        await new Promise((resolve, reject) => {
          http.get(callback, (response) => {
            response.resume();
            response.once("end", resolve);
          }).once("error", reject);
        });
      },
    });
    await assert.rejects(client.authorize(), scenario.message);
  }
});

test("Google Photos token errors and expired authorization are explicit", async () => {
  const networkClient = new GooglePhotosClient(clientId, { fetchImpl: async () => { throw new Error("offline"); } });
  await assert.rejects(networkClient.tokenRequest({ grant_type: "authorization_code" }), /could not reach Google's authorization service/);
  const invalidClient = new GooglePhotosClient(clientId, { fetchImpl: async () => new Response("{") });
  await assert.rejects(invalidClient.tokenRequest({ grant_type: "authorization_code" }), /invalid response/);
  const rejectedClient = new GooglePhotosClient(clientId, {
    fetchImpl: async () => new Response(JSON.stringify({
      error: "invalid_client",
      error_description: "Missing required parameter:\nclient_secret",
    }), { status: 400 }),
  });
  await assert.rejects(rejectedClient.tokenRequest({ grant_type: "authorization_code" }), /invalid_client.*HTTP 400.*Missing required parameter: client_secret.*OAuth client setup/);
  assert.throws(() => rejectedClient.setTokens({ access_token: "", expires_in: 60 }), /valid authorization/);
  await assert.rejects(rejectedClient.refresh(), /authorization expired/);
  await assert.rejects(rejectedClient.request("https://photoslibrary.googleapis.com/v1/albums"), /authorization expired/);
});

test("Google Photos resumable upload reports byte progress and creates append-only media", async () => {
  const chunks = [];
  const requests = [];
  const client = new GooglePhotosClient(clientId, {
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      if (url === uploadEndpoint) {
        return new Response(null, {
          status: 200,
          headers: {
            "x-goog-upload-url": `${uploadEndpoint}?upload_id=opaque`,
            "x-goog-upload-chunk-granularity": "262144",
          },
        });
      }
      if (url.startsWith(`${uploadEndpoint}?upload_id=`)) {
        chunks.push({
          offset: options.headers["X-Goog-Upload-Offset"],
          command: options.headers["X-Goog-Upload-Command"],
          length: options.body.length,
        });
        return new Response(options.headers["X-Goog-Upload-Command"].includes("finalize") ? "opaque-upload-token" : null, { status: 200 });
      }
      if (url === mediaEndpoint) {
        return new Response(JSON.stringify({
          newMediaItemResults: [{ status: { message: "Success" }, mediaItem: { id: "created-item" } }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      assert.fail(`Unexpected Google API request: ${url}`);
    },
  });
  client.accessToken = "access-token";
  client.expiresAt = Date.now() + 60_000;
  client.refreshToken = "refresh-token";
  const bytes = Buffer.alloc(8 * 1024 * 1024 + 1, 7);
  const progress = [];
  const token = await client.uploadMedia(Readable.from([bytes]), {
    size: bytes.length, mimeType: "image/jpeg", onProgress: (value) => progress.push(value),
  });
  assert.equal(token, "opaque-upload-token");
  assert.deepEqual(chunks, [
    { offset: "0", command: "upload", length: 8 * 1024 * 1024 },
    { offset: String(8 * 1024 * 1024), command: "upload, finalize", length: 1 },
  ]);
  assert.equal(progress.at(-1).bytesSent, bytes.length);

  const created = await client.createMediaItem(token, "photo.jpg", "album-id");
  assert.deepEqual(created, { id: "created-item", productUrl: null });
  const createRequest = requests.find(({ url }) => url === mediaEndpoint);
  assert.equal(createRequest.options.method, "POST");
  assert.deepEqual(JSON.parse(createRequest.options.body), {
    newMediaItems: [{ simpleMediaItem: { uploadToken: token, fileName: "photo.jpg" } }],
    albumId: "album-id",
  });
  assert.equal(requests.some(({ options }) => ["PATCH", "DELETE", "PUT"].includes(options.method)), false);
});

test("Google Photos album and upload responses validate provider results", async () => {
  const albumClient = activeClient(async (url, options) => {
    assert.equal(url, "https://photoslibrary.googleapis.com/v1/albums");
    assert.equal(options.method, "POST");
    return new Response(JSON.stringify({ id: "album-id" }), { status: 200 });
  });
  assert.equal(await albumClient.createAlbum("Trip"), "album-id");

  const invalidAlbumClient = activeClient(async () => new Response("invalid"));
  await assert.rejects(invalidAlbumClient.createAlbum("Trip"), /invalid album response/);
  const missingAlbumId = activeClient(async () => new Response(JSON.stringify({}), { status: 200 }));
  await assert.rejects(missingAlbumId.createAlbum("Trip"), /did not return an album ID/);
  const failedAlbum = activeClient(async () => new Response("{}", { status: 429 }));
  await assert.rejects(failedAlbum.createAlbum("Trip"), (error) =>
    error.retryable && !error.uncertain && /Wait at least 30 seconds/.test(error.message));

  const invalidGranularity = activeClient(async () => new Response(null, {
    status: 200,
    headers: {
      "x-goog-upload-url": `${uploadEndpoint}?upload_id=opaque`,
      "x-goog-upload-chunk-granularity": "0",
    },
  }));
  await assert.rejects(invalidGranularity.uploadMedia(Readable.from([Buffer.from("x")]), {
    size: 1, mimeType: "image/jpeg",
  }), /unsupported upload chunk size/);
  await assert.rejects(invalidGranularity.uploadMedia(Readable.from([]), { size: 0, mimeType: "image/jpeg" }), /invalid size/);

  const validStart = async () => new Response(null, {
    status: 200,
    headers: {
      "x-goog-upload-url": `${uploadEndpoint}?upload_id=opaque`,
      "x-goog-upload-chunk-granularity": "262144",
    },
  });
  const emptySource = activeClient(validStart);
  await assert.rejects(emptySource.uploadMedia(Readable.from([]), { size: 1, mimeType: "image/jpeg" }), /empty media file/);
  const changedSource = activeClient(validStart);
  await assert.rejects(changedSource.uploadMedia(Readable.from([Buffer.from("x")]), { size: 2, mimeType: "image/jpeg" }), /size changed/);
});

test("Google Photos client IDs and upload endpoints are validated", () => {
  assert.equal(validGoogleClientId(clientId), true);
  assert.equal(validGoogleClientId("client.example.com"), false);
  assert.equal(validateUploadUrl(`${uploadEndpoint}?upload_id=opaque`), `${uploadEndpoint}?upload_id=opaque`);
  assert.throws(() => validateUploadUrl("https://photoslibrary.googleapis.com.attacker.test/v1/uploads"), /unsupported upload address/);
  assert.throws(() => new GooglePhotosClient("invalid"), /valid Google OAuth client ID/);
});

test("Google Photos refreshes once after an expired bearer token and rejects untrusted API hosts", async () => {
  let tokenCalls = 0;
  let apiCalls = 0;
  const client = new GooglePhotosClient(clientId, {
    fetchImpl: async (url, options) => {
      if (url === "https://oauth2.googleapis.com/token") {
        tokenCalls += 1;
        assert.equal(options.body.get("grant_type"), "refresh_token");
        return new Response(JSON.stringify({ access_token: "refreshed", expires_in: 3600 }), { status: 200 });
      }
      apiCalls += 1;
      if (apiCalls === 1) return new Response("unauthorized", { status: 401 });
      assert.equal(options.headers.Authorization, "Bearer refreshed");
      return new Response("ok", { status: 200 });
    },
  });
  client.refreshToken = "refresh-token";
  client.expiresAt = Date.now() - 1;
  assert.equal(await (await client.request("https://photoslibrary.googleapis.com/v1/albums")).text(), "ok");
  assert.equal(tokenCalls, 2);
  assert.equal(apiCalls, 2);
  await assert.rejects(client.request("https://photoslibrary.googleapis.com.evil.test/v1/albums"), /unexpected address/);
});

test("Google Photos media-item API failures distinguish retryable and uncertain outcomes", async () => {
  const exhausted = activeClient(async () => new Response(JSON.stringify({
    newMediaItemResults: [{ status: { code: 8 } }],
  }), { status: 200 }));
  await assert.rejects(exhausted.createMediaItem("token", "photo.jpg"), (error) => error.retryable && !error.uncertain);

  const uncertain = activeClient(async () => new Response(JSON.stringify({
    newMediaItemResults: [{ status: { code: 14 } }],
  }), { status: 200 }));
  await assert.rejects(uncertain.createMediaItem("token", "photo.jpg"), (error) => !error.retryable && error.uncertain);

  const missingId = activeClient(async () => new Response(JSON.stringify({
    newMediaItemResults: [{ mediaItem: {} }],
  }), { status: 200 }));
  await assert.rejects(missingId.createMediaItem("token", "photo.jpg"), (error) => error.uncertain);
});

test("uncertain media-creation failures are not offered as safe retries", async () => {
  const client = new GooglePhotosClient(clientId, {
    fetchImpl: async () => new Response("service failure", { status: 500 }),
  });
  client.accessToken = "access-token";
  client.refreshToken = "refresh-token";
  client.expiresAt = Date.now() + 60_000;
  await assert.rejects(client.createMediaItem("upload-token", "photo.jpg"), (error) => {
    assert.equal(error.uncertain, true);
    assert.equal(error.retryable, false);
    return true;
  });
});
