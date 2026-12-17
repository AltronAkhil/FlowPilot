import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  KEY_PREFIX,
  DEFAULT_SCOPES,
  generateConnectKey,
  verifyConnectKey,
  revokeConnectKey,
  regenerateConnectKey,
  touchConnectKey
} from "../connectKeys.js";
import { createKeyStore } from "../keyStore.mjs";

test("unique key generation with least-privilege default scope", async () => {
  const a = await generateConnectKey({ name: "Antigravity", client: "antigravity" });
  const b = await generateConnectKey({ name: "Claude", client: "claude" });

  assert.notEqual(a.plaintextKey, b.plaintextKey);
  assert.notEqual(a.record.keyHash, b.record.keyHash);
  assert.ok(a.plaintextKey.startsWith(KEY_PREFIX));
  assert.deepEqual(a.record.scopes, DEFAULT_SCOPES);
  assert.deepEqual(a.record.scopes, ["inspect"]);
  assert.equal(Object.hasOwn(a.record, "plaintextKey"), false);
});

test("key verification succeeds for valid key and scope", async () => {
  const { record, plaintextKey } = await generateConnectKey({
    client: "claude",
    scopes: ["inspect", "prompt"]
  });

  const ok = await verifyConnectKey(plaintextKey, [record], "prompt");
  assert.equal(ok.valid, true);
  assert.equal(ok.reason, "ok");
});

test("invalid keys and malformed records are rejected", async () => {
  const { record } = await generateConnectKey({ client: "chatgpt" });

  const badFormat = await verifyConnectKey("not_a_key", [record]);
  assert.equal(badFormat.valid, false);
  assert.equal(badFormat.reason, "invalid_format");

  const notFound = await verifyConnectKey(`${KEY_PREFIX}nonexistent_1234567890`, [record]);
  assert.equal(notFound.valid, false);
  assert.equal(notFound.reason, "not_found");

  const malformed = await verifyConnectKey(`${KEY_PREFIX}nonexistent_1234567890`, [{ id: "bad" }]);
  assert.equal(malformed.valid, false);
});

test("revoked keys cannot authenticate", async () => {
  const { record, plaintextKey } = await generateConnectKey({ client: "gemini" });
  const revokedList = revokeConnectKey([record], record.id);
  const res = await verifyConnectKey(plaintextKey, revokedList, "inspect");
  assert.equal(res.valid, false);
  assert.equal(res.reason, "revoked");
});

test("regenerated keys revoke old key and issue working new key", async () => {
  const { record, plaintextKey: oldKey } = await generateConnectKey({
    name: "Ollama",
    client: "ollama",
    scopes: ["inspect", "prompt"]
  });
  const { records, plaintextKey: newKey } = await regenerateConnectKey([record], record.id);

  assert.notEqual(oldKey, newKey);
  assert.equal((await verifyConnectKey(oldKey, records)).reason, "revoked");
  assert.equal((await verifyConnectKey(newKey, records, "prompt")).valid, true);
});

test("insufficient permissions and empty permissions are rejected", async () => {
  const inspectOnly = await generateConnectKey({ client: "antigravity" });
  const denied = await verifyConnectKey(inspectOnly.plaintextKey, [inspectOnly.record], "generate");
  assert.equal(denied.valid, false);
  assert.equal(denied.reason, "insufficient_scope");

  const emptyPerms = await generateConnectKey({ client: "custom", scopes: [] });
  const emptyDenied = await verifyConnectKey(emptyPerms.plaintextKey, [emptyPerms.record], "inspect");
  assert.equal(emptyDenied.valid, false);
  assert.equal(emptyDenied.reason, "insufficient_scope");
});

test("invalid clients and scopes throw validation errors", async () => {
  await assert.rejects(
    () => generateConnectKey({ client: "unknown_bot" }),
    RangeError
  );
  await assert.rejects(
    () => generateConnectKey({ client: "claude", scopes: ["admin"] }),
    RangeError
  );
  await assert.rejects(
    () => generateConnectKey({ client: "claude", scopes: "inspect" }),
    TypeError
  );
});

test("expired keys are rejected", async () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  const { record, plaintextKey } = await generateConnectKey({
    client: "chatgpt",
    expiresAt: past
  });
  const res = await verifyConnectKey(plaintextKey, [record], "inspect");
  assert.equal(res.valid, false);
  assert.equal(res.reason, "expired");
});

test("persistent storage survives restart and updates lastUsedAt only on success", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-keys-"));
  const storePath = path.join(tmpDir, "connect-keys.json");

  const store1 = createKeyStore(storePath);
  const { record, plaintextKey } = await store1.createKey({
    name: "Antigravity",
    client: "antigravity",
    scopes: ["inspect", "prompt"]
  });
  assert.equal(record.lastUsedAt, null);

  // Simulate restart with a new store instance
  const store2 = createKeyStore(storePath);
  const badAuth = await store2.verifyAndTouch(`${KEY_PREFIX}wrong_key_1234567890`, "inspect");
  assert.equal(badAuth.valid, false);
  const afterBad = await store2.load();
  assert.equal(afterBad[0].lastUsedAt, null);

  const goodAuth = await store2.verifyAndTouch(plaintextKey, "prompt");
  assert.equal(goodAuth.valid, true);
  assert.ok(typeof goodAuth.record.lastUsedAt === "string");

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("corrupted storage recovers gracefully", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-corrupt-"));
  const storePath = path.join(tmpDir, "connect-keys.json");
  await fs.writeFile(storePath, "{not valid json", "utf8");

  const store = createKeyStore(storePath);
  const loaded = await store.load();
  assert.deepEqual(loaded, []);

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("concurrent key updates do not overwrite each other", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-concurrent-"));
  const storePath = path.join(tmpDir, "connect-keys.json");
  const store = createKeyStore(storePath);

  await Promise.all([
    store.createKey({ name: "Key 1", client: "antigravity" }),
    store.createKey({ name: "Key 2", client: "claude" }),
    store.createKey({ name: "Key 3", client: "chatgpt" }),
    store.createKey({ name: "Key 4", client: "gemini" })
  ]);

  const loaded = await store.load();
  assert.equal(loaded.length, 4);

  await fs.rm(tmpDir, { recursive: true, force: true });
});
