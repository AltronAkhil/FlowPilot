import test from "node:test";
import assert from "node:assert/strict";
import {
  KEY_PREFIX,
  generateConnectKey,
  verifyConnectKey,
  revokeConnectKey,
  regenerateConnectKey,
  touchConnectKey
} from "../connectKeys.js";

test("generateConnectKey creates prefixed key without storing plaintext in record", async () => {
  const { record, plaintextKey } = await generateConnectKey({
    name: "Antigravity Local",
    client: "antigravity",
    scopes: ["inspect", "prompt"]
  });

  assert.ok(plaintextKey.startsWith(KEY_PREFIX));
  assert.equal(record.client, "antigravity");
  assert.deepEqual(record.scopes, ["inspect", "prompt"]);
  assert.equal(record.revokedAt, null);
  assert.equal(record.lastUsedAt, null);
  assert.equal(Object.hasOwn(record, "plaintextKey"), false);
  assert.ok(record.keyHash.length === 64);
});

test("verifyConnectKey accepts valid key and enforces scopes", async () => {
  const { record, plaintextKey } = await generateConnectKey({
    name: "Claude Desktop",
    client: "claude",
    scopes: ["inspect"]
  });

  const ok = await verifyConnectKey(plaintextKey, [record], "inspect");
  assert.equal(ok.valid, true);
  assert.equal(ok.reason, "ok");

  const denied = await verifyConnectKey(plaintextKey, [record], "generate");
  assert.equal(denied.valid, false);
  assert.equal(denied.reason, "insufficient_scope");
});

test("verifyConnectKey rejects invalid and revoked keys", async () => {
  const { record, plaintextKey } = await generateConnectKey({ client: "chatgpt" });

  const badFormat = await verifyConnectKey("not_a_key", [record]);
  assert.equal(badFormat.valid, false);
  assert.equal(badFormat.reason, "invalid_format");

  const notFound = await verifyConnectKey(`${KEY_PREFIX}nonexistent`, [record]);
  assert.equal(notFound.valid, false);
  assert.equal(notFound.reason, "not_found");

  const revokedList = revokeConnectKey([record], record.id);
  const revoked = await verifyConnectKey(plaintextKey, revokedList);
  assert.equal(revoked.valid, false);
  assert.equal(revoked.reason, "revoked");
});

test("regenerateConnectKey revokes old key and issues new working key", async () => {
  const { record, plaintextKey: oldKey } = await generateConnectKey({
    name: "Gemini Agent",
    client: "gemini"
  });

  const { records, plaintextKey: newKey } = await regenerateConnectKey([record], record.id);
  assert.equal(records.length, 2);
  assert.notEqual(oldKey, newKey);

  const oldCheck = await verifyConnectKey(oldKey, records);
  assert.equal(oldCheck.valid, false);
  assert.equal(oldCheck.reason, "revoked");

  const newCheck = await verifyConnectKey(newKey, records);
  assert.equal(newCheck.valid, true);
});

test("touchConnectKey updates lastUsedAt", async () => {
  const { record } = await generateConnectKey({ client: "ollama" });
  const updated = touchConnectKey([record], record.id);
  assert.ok(typeof updated[0].lastUsedAt === "string");
});
