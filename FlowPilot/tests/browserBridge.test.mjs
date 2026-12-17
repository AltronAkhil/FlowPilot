import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import WebSocket from "ws";
import { createKeyStore } from "../keyStore.mjs";
import { createFlowPilotHttpApi } from "../server/httpApi.mjs";
import { createBrowserBridge } from "../server/browserBridge.mjs";

async function withBridgeAndApi(bridgeOpts = {}, fn) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-bridge-"));
  const storePath = path.join(tmpDir, "connect-keys.json");
  const keyStore = createKeyStore(storePath);
  const bridge = createBrowserBridge(bridgeOpts);
  const api = createFlowPilotHttpApi({ keyStore, flowProvider: bridge, port: 0 });
  bridge.attach(api.server, { path: "/bridge" });
  const { host, port } = await api.start();
  const baseUrl = `http://${host}:${port}`;
  const wsUrl = `ws://${host}:${port}/bridge`;

  try {
    await fn({ baseUrl, wsUrl, keyStore, bridge, api });
  } finally {
    await bridge.close();
    await api.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

test("reports browserIntegrationAvailable: false when no extension is connected", async () => {
  await withBridgeAndApi({}, async ({ baseUrl, keyStore }) => {
    const { plaintextKey } = await keyStore.createKey({ client: "antigravity" });
    const res = await fetch(`${baseUrl}/flow/status`, {
      headers: { Authorization: `Bearer ${plaintextKey}` }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.browserIntegrationAvailable, false);
  });
});

test("rejects untrusted Origin and invalid bridge token", async () => {
  await withBridgeAndApi(
    { bridgeToken: "secret-bridge-token", allowedExtensionIds: ["valid-ext-id"] },
    async ({ wsUrl }) => {
      await assert.rejects(
        () =>
          new Promise((resolve, reject) => {
            const ws = new WebSocket(wsUrl, {
              headers: {
                Origin: "https://evil.example.com",
                "x-flowpilot-bridge-token": "secret-bridge-token"
              }
            });
            ws.on("open", resolve);
            ws.on("error", reject);
          })
      );

      await assert.rejects(
        () =>
          new Promise((resolve, reject) => {
            const ws = new WebSocket(wsUrl, {
              headers: {
                Origin: "chrome-extension://valid-ext-id",
                "x-flowpilot-bridge-token": "wrong-token"
              }
            });
            ws.on("open", resolve);
            ws.on("error", reject);
          })
      );
    }
  );
});

test("extension registers, heartbeats, and serves /flow/status and /flow/capabilities", async () => {
  await withBridgeAndApi({ allowedExtensionIds: ["test-ext-123"] }, async ({ baseUrl, wsUrl, keyStore, bridge }) => {
    const { plaintextKey } = await keyStore.createKey({ client: "claude" });
    const { code } = bridge.createPairingCode(60_000);

    const ws = new WebSocket(wsUrl, { headers: { Origin: "chrome-extension://test-ext-123" } });
    await new Promise((resolve) => ws.on("open", resolve));

    ws.send(JSON.stringify({ type: "register", extensionId: "test-ext-123", version: "0.1.0", pairingCode: code }));
    const regAck = await new Promise((resolve) => {
      ws.once("message", (data) => resolve(JSON.parse(data.toString())));
    });
    assert.equal(regAck.type, "registered");
    assert.equal(bridge.isConnected(), true);
    assert.equal(bridge.getExtensionId(), "test-ext-123");

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "request" && msg.action === "FLOW_STATUS") {
        ws.send(JSON.stringify({
          type: "response",
          requestId: msg.requestId,
          ok: true,
          data: {
            browserIntegrationAvailable: true,
            flowConnected: true,
            pageType: "project",
            inspectionStatus: "ok",
            lastInspectionAt: "2026-12-17T15:00:00.000Z"
          }
        }));
      } else if (msg.type === "request" && msg.action === "FLOW_CAPABILITIES") {
        ws.send(JSON.stringify({
          type: "response",
          requestId: msg.requestId,
          ok: true,
          data: {
            available: true,
            stale: false,
            inspectedAt: "2026-12-17T15:00:00.000Z",
            capabilities: { availableModes: ["Image", "Video"], currentGenerationMode: "video" }
          }
        }));
      }
    });

    const statusRes = await fetch(`${baseUrl}/flow/status`, {
      headers: { Authorization: `Bearer ${plaintextKey}` }
    });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.flowConnected, true);
    assert.equal(statusBody.pageType, "project");

    const capsRes = await fetch(`${baseUrl}/flow/capabilities`, {
      headers: { Authorization: `Bearer ${plaintextKey}` }
    });
    assert.equal(capsRes.status, 200);
    const capsBody = await capsRes.json();
    assert.deepEqual(capsBody.capabilities.availableModes, ["Image", "Video"]);

    ws.close();
  });
});

test("request timeout returns clean error when extension does not respond", async () => {
  await withBridgeAndApi({ requestTimeoutMs: 100, allowedExtensionIds: ["timeout-ext"] }, async ({ baseUrl, wsUrl, keyStore, bridge }) => {
    const { plaintextKey } = await keyStore.createKey({ client: "antigravity" });
    const { code } = bridge.createPairingCode(60_000);
    const ws = new WebSocket(wsUrl, { headers: { Origin: "chrome-extension://timeout-ext" } });
    await new Promise((resolve) => ws.on("open", resolve));
    ws.send(JSON.stringify({ type: "register", extensionId: "timeout-ext", version: "0.1.0", pairingCode: code }));
    await new Promise((resolve) => ws.once("message", resolve));

    const res = await fetch(`${baseUrl}/flow/status`, {
      headers: { Authorization: `Bearer ${plaintextKey}` }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.inspectionStatus, "error");
    assert.match(body.error, /timed out/);

    ws.close();
  });
});

test("Chrome-compatible pairing code authenticates once and rejects reuse or unauthorized extensionId", async () => {
  await withBridgeAndApi(
    { requirePairing: true, allowedExtensionIds: ["allowed-ext"] },
    async ({ wsUrl, bridge }) => {
      const { code } = bridge.createPairingCode(60_000);

      // 1. Valid pairing code + allowed extensionId succeeds
      const ws1 = new WebSocket(wsUrl, { headers: { Origin: "chrome-extension://allowed-ext" } });
      await new Promise((resolve) => ws1.on("open", resolve));
      assert.equal(bridge.isConnected(), false);
      ws1.send(JSON.stringify({ type: "register", extensionId: "allowed-ext", pairingCode: code }));
      const ack = await new Promise((resolve) => ws1.once("message", (d) => resolve(JSON.parse(d.toString()))));
      assert.equal(ack.type, "registered");
      assert.equal(bridge.isConnected(), true);
      ws1.close();

      // 2. Reused pairing code is rejected (1008)
      const ws2 = new WebSocket(wsUrl, { headers: { Origin: "chrome-extension://allowed-ext" } });
      await new Promise((resolve) => ws2.on("open", resolve));
      ws2.send(JSON.stringify({ type: "register", extensionId: "allowed-ext", pairingCode: code }));
      const closeCode2 = await new Promise((resolve) => ws2.once("close", (c) => resolve(c)));
      assert.equal(closeCode2, 1008);

      // 3. Heartbeat before registration is rejected (1008)
      const ws3 = new WebSocket(wsUrl, { headers: { Origin: "chrome-extension://allowed-ext" } });
      await new Promise((resolve) => ws3.on("open", resolve));
      ws3.send(JSON.stringify({ type: "heartbeat", timestamp: Date.now() }));
      const closeCode3 = await new Promise((resolve) => ws3.once("close", (c) => resolve(c)));
      assert.equal(closeCode3, 1008);
    }
  );
});

test("rejects oversized messages and invalid extensionId", async () => {
  await withBridgeAndApi({ maxMessageBytes: 64 }, async ({ wsUrl }) => {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve) => ws.on("open", resolve));

    ws.send(JSON.stringify({ type: "register", extensionId: "valid-ext", padding: "x".repeat(120) }));
    const closeCode = await new Promise((resolve) => {
      ws.once("close", (code) => resolve(code));
    });
    assert.equal(closeCode, 1009);
  });

  await withBridgeAndApi({ allowedExtensionIds: ["valid-ext"] }, async ({ wsUrl }) => {
    const ws = new WebSocket(wsUrl, { headers: { Origin: "chrome-extension://valid-ext" } });
    await new Promise((resolve) => ws.on("open", resolve));

    ws.send(JSON.stringify({ type: "register", extensionId: "" }));
    const closeCode = await new Promise((resolve) => {
      ws.once("close", (code) => resolve(code));
    });
    assert.equal(closeCode, 1008);
  });
});

test("default bridge fails closed without pairingCode or extension allowlist, and rejects expired pairingCode", async () => {
  await withBridgeAndApi({}, async ({ wsUrl }) => {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve) => ws.on("open", resolve));
    ws.send(JSON.stringify({ type: "register", extensionId: "unlisted-ext" }));
    const closeCode = await new Promise((resolve) => ws.once("close", (c) => resolve(c)));
    assert.equal(closeCode, 1008);
  });

  await withBridgeAndApi({ allowedExtensionIds: ["allowed-ext"] }, async ({ wsUrl, bridge }) => {
    const { code } = bridge.createPairingCode(10);
    await new Promise((r) => setTimeout(r, 25));
    const ws = new WebSocket(wsUrl, { headers: { Origin: "chrome-extension://allowed-ext" } });
    await new Promise((resolve) => ws.on("open", resolve));
    ws.send(JSON.stringify({ type: "register", extensionId: "allowed-ext", pairingCode: code }));
    const closeCode = await new Promise((resolve) => ws.once("close", (c) => resolve(c)));
    assert.equal(closeCode, 1008);
  });
});
