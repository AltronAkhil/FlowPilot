import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { createKeyStore } from "../keyStore.mjs";
import { createFlowPilotHttpApi } from "../server/httpApi.mjs";

async function withTestApi({ flowProvider = null, rateLimitMax = 120, allowedOrigins = [] } = {}, fn) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-http-"));
  const storePath = path.join(tmpDir, "connect-keys.json");
  const keyStore = createKeyStore(storePath);
  const api = createFlowPilotHttpApi({
    keyStore,
    flowProvider,
    port: 0,
    rateLimitMax,
    allowedOrigins
  });
  const { host, port } = await api.start();
  const baseUrl = `http://${host}:${port}`;
  try {
    await fn({ baseUrl, keyStore, api, host, port });
  } finally {
    await api.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

test("server binds exclusively to 127.0.0.1 and GET /health succeeds", async () => {
  await withTestApi({}, async ({ baseUrl, api }) => {
    const addr = api.server.address();
    assert.equal(addr.address, "127.0.0.1");

    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.equal(body.apiVersion, "v1");
    assert.equal(body.service, "flowpilot-local-api");
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  });
});

test("authentication enforces 401 for missing, invalid, expired, and revoked keys", async () => {
  await withTestApi({}, async ({ baseUrl, keyStore }) => {
    const missing = await fetch(`${baseUrl}/flow/status`);
    assert.equal(missing.status, 401);

    const invalid = await fetch(`${baseUrl}/flow/status`, {
      headers: { Authorization: "Bearer fp_live_invalid_key_1234567890" }
    });
    assert.equal(invalid.status, 401);

    const past = new Date(Date.now() - 60_000).toISOString();
    const expired = await keyStore.createKey({ client: "claude", expiresAt: past });
    const expiredRes = await fetch(`${baseUrl}/flow/status`, {
      headers: { Authorization: `Bearer ${expired.plaintextKey}` }
    });
    assert.equal(expiredRes.status, 401);

    const active = await keyStore.createKey({ client: "antigravity" });
    await keyStore.revokeKey(active.record.id);
    const revokedRes = await fetch(`${baseUrl}/flow/status`, {
      headers: { Authorization: `Bearer ${active.plaintextKey}` }
    });
    assert.equal(revokedRes.status, 401);
  });
});

test("scope enforcement returns 403 when inspect scope is missing and 200 when present", async () => {
  await withTestApi({}, async ({ baseUrl, keyStore }) => {
    const noScope = await keyStore.createKey({ client: "custom", scopes: [] });
    const forbidden = await fetch(`${baseUrl}/flow/status`, {
      headers: { Authorization: `Bearer ${noScope.plaintextKey}` }
    });
    assert.equal(forbidden.status, 403);

    const valid = await keyStore.createKey({ client: "antigravity" }); // default ["inspect"]
    const ok = await fetch(`${baseUrl}/flow/status`, {
      headers: { Authorization: `Bearer ${valid.plaintextKey}` }
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.browserIntegrationAvailable, false);
  });
});

test("GET /flow/status and GET /flow/capabilities return real provider data", async () => {
  const flowProvider = {
    getStatus: async () => ({
      browserIntegrationAvailable: true,
      flowConnected: true,
      inspectionStatus: "ok",
      lastInspectionAt: "2026-12-17T14:00:00.000Z"
    }),
    getCapabilities: async () => ({
      available: true,
      stale: false,
      inspectedAt: "2026-12-17T14:00:00.000Z",
      capabilities: {
        availableModes: ["Image", "Video"],
        currentGenerationMode: "video",
        aspectRatios: ["16:9", "9:16"]
      }
    })
  };

  await withTestApi({ flowProvider }, async ({ baseUrl, keyStore }) => {
    const { plaintextKey } = await keyStore.createKey({ client: "claude" });
    const headers = { Authorization: `Bearer ${plaintextKey}` };

    const statusRes = await fetch(`${baseUrl}/flow/status`, { headers });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.flowConnected, true);

    const capsRes = await fetch(`${baseUrl}/flow/capabilities`, { headers });
    assert.equal(capsRes.status, 200);
    const capsBody = await capsRes.json();
    assert.deepEqual(capsBody.capabilities.availableModes, ["Image", "Video"]);
  });
});

test("rejects query-string keys, unsupported methods, unexpected Host, and untrusted Origin", async () => {
  await withTestApi({}, async ({ baseUrl, host, port }) => {
    const queryRes = await fetch(`${baseUrl}/flow/status?key=fp_live_123`);
    assert.equal(queryRes.status, 400);

    const postHealth = await fetch(`${baseUrl}/health`, { method: "POST" });
    assert.equal(postHealth.status, 405);

    const badOrigin = await fetch(`${baseUrl}/health`, {
      headers: { Origin: "https://evil.example.com" }
    });
    assert.equal(badOrigin.status, 403);

    // Raw http.request to test custom Host header (DNS rebinding protection)
    const hostStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host,
          port,
          path: "/health",
          method: "GET",
          headers: { Host: "evil.localhost:3847" }
        },
        (res) => resolve(res.statusCode)
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(hostStatus, 403);
  });
});

test("rate limiting returns 429 when threshold is exceeded", async () => {
  await withTestApi({ rateLimitMax: 2 }, async ({ baseUrl }) => {
    assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/health`)).status, 429);
  });
});

test("enforces 413 payload limit, 404 unknown route, stale capabilities, and 500 without leaking secrets", async () => {
  const flowProvider = {
    getStatus: async () => {
      throw new Error("C:\\secret\\path\\leak stack trace");
    },
    getCapabilities: async () => ({
      available: true,
      stale: true,
      inspectedAt: "2026-12-17T10:00:00.000Z",
      capabilities: null
    })
  };

  await withTestApi({ flowProvider }, async ({ baseUrl, keyStore, host, port }) => {
    const { plaintextKey } = await keyStore.createKey({ client: "antigravity" });
    const headers = { Authorization: `Bearer ${plaintextKey}` };

    const notFound = await fetch(`${baseUrl}/unknown/route`, { headers });
    assert.equal(notFound.status, 404);

    const staleRes = await fetch(`${baseUrl}/flow/capabilities`, { headers });
    assert.equal(staleRes.status, 200);
    const staleBody = await staleRes.json();
    assert.equal(staleBody.stale, true);

    const errRes = await fetch(`${baseUrl}/flow/status`, { headers });
    assert.equal(errRes.status, 500);
    const errText = await errRes.text();
    assert.equal(errText.includes("secret"), false);
    assert.equal(errText.includes(plaintextKey), false);

    // 413 Payload Too Large via Content-Length header
    const tooLargeStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host,
          port,
          path: "/health",
          method: "GET",
          headers: { "Content-Length": "9999999" }
        },
        (res) => resolve(res.statusCode)
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(tooLargeStatus, 413);
  });
});
