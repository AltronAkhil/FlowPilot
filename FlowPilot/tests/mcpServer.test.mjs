import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createKeyStore } from "../keyStore.mjs";
import { createFlowPilotHttpApi } from "../server/httpApi.mjs";
import { createFlowPilotMcpServer, validateApiUrl } from "../server/mcpServer.mjs";

async function withMcpAndApi({ connectKeyOverride = null, scopes = ["inspect"], flowProvider = null } = {}, fn) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-mcp-"));
  const storePath = path.join(tmpDir, "connect-keys.json");
  const keyStore = createKeyStore(storePath);
  const { record, plaintextKey } = await keyStore.createKey({ client: "antigravity", scopes });

  const api = createFlowPilotHttpApi({ keyStore, flowProvider, port: 0 });
  const { host, port } = await api.start();
  const apiUrl = `http://${host}:${port}`;

  const { server } = createFlowPilotMcpServer({
    apiUrl,
    connectKey: connectKeyOverride !== null ? connectKeyOverride : plaintextKey
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    await fn({ client, keyStore, record, plaintextKey, apiUrl });
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await api.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

test("validateApiUrl rejects external hosts and non-http protocols", () => {
  assert.equal(validateApiUrl("http://127.0.0.1:3847"), "http://127.0.0.1:3847");
  assert.equal(validateApiUrl("http://localhost:3847"), "http://localhost:3847");
  assert.throws(() => validateApiUrl("https://127.0.0.1:3847"), /http: protocol/);
  assert.throws(() => validateApiUrl("http://evil.example.com:3847"), /127\.0\.0\.1 or localhost/);
  assert.throws(() => validateApiUrl("not-a-url"), /valid URL/);
});

test("MCP server lists all expected tools with read-only annotations on inspection tools", async () => {
  await withMcpAndApi({}, async ({ client }) => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "flow_cancel_generation",
      "flow_capabilities",
      "flow_generate",
      "flow_generation_status",
      "flow_health",
      "flow_status"
    ]);
    for (const tool of tools) {
      if (["flow_health", "flow_status", "flow_capabilities", "flow_generation_status"].includes(tool.name)) {
        assert.equal(tool.annotations?.readOnlyHint, true);
      }
    }
  });
});

test("flow_health, flow_status, and flow_capabilities return real Phase 2E API data", async () => {
  const flowProvider = {
    getStatus: async () => ({
      browserIntegrationAvailable: true,
      flowConnected: true,
      inspectionStatus: "ok",
      lastInspectionAt: "2026-12-17T14:30:00.000Z"
    }),
    getCapabilities: async () => ({
      available: true,
      stale: false,
      inspectedAt: "2026-12-17T14:30:00.000Z",
      capabilities: { availableModes: ["Image", "Video"], currentGenerationMode: "video" }
    })
  };

  await withMcpAndApi({ flowProvider }, async ({ client }) => {
    const health = await client.callTool({ name: "flow_health", arguments: {} });
    assert.equal(health.isError, undefined);
    const healthJson = JSON.parse(health.content[0].text);
    assert.equal(healthJson.status, "ok");

    const status = await client.callTool({ name: "flow_status", arguments: {} });
    assert.equal(status.isError, undefined);
    const statusJson = JSON.parse(status.content[0].text);
    assert.equal(statusJson.flowConnected, true);

    const caps = await client.callTool({ name: "flow_capabilities", arguments: {} });
    assert.equal(caps.isError, undefined);
    const capsJson = JSON.parse(caps.content[0].text);
    assert.deepEqual(capsJson.capabilities.availableModes, ["Image", "Video"]);
  });
});

test("missing, revoked, and insufficient-scope Connect Keys return sanitized errors", async () => {
  await withMcpAndApi({ connectKeyOverride: "" }, async ({ client }) => {
    const res = await client.callTool({ name: "flow_status", arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /FLOWPILOT_CONNECT_KEY is not configured/);
  });

  await withMcpAndApi({ scopes: [] }, async ({ client, plaintextKey }) => {
    const res = await client.callTool({ name: "flow_capabilities", arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /FORBIDDEN \(403\)/);
    assert.equal(res.content[0].text.includes(plaintextKey), false);
  });

  await withMcpAndApi({}, async ({ client, keyStore, record, plaintextKey }) => {
    await keyStore.revokeKey(record.id);
    const res = await client.callTool({ name: "flow_status", arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /UNAUTHORIZED \(401\)/);
    assert.equal(res.content[0].text.includes(plaintextKey), false);
  });
});
