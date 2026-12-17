import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import {
  KEY_PREFIX,
  DEFAULT_SCOPES,
  generateConnectKey,
  verifyConnectKey,
  revokeConnectKey,
  regenerateConnectKey
} from "../connectKeys.js";
import { createKeyStore, KeyStoreError } from "../keyStore.mjs";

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
  await assert.rejects(() => generateConnectKey({ client: "unknown_bot" }), RangeError);
  await assert.rejects(() => generateConnectKey({ client: "claude", scopes: ["admin"] }), RangeError);
  await assert.rejects(() => generateConnectKey({ client: "claude", scopes: "inspect" }), TypeError);
});

test("expired keys are rejected and invalid expiresAt throws", async () => {
  await assert.rejects(() => generateConnectKey({ client: "chatgpt", expiresAt: "tomorrow" }), TypeError);
  await assert.rejects(() => generateConnectKey({ client: "chatgpt", expiresAt: "2026-12-31" }), TypeError);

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
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");

    const store1 = createKeyStore(storePath);
    const { record, plaintextKey } = await store1.createKey({
      name: "Antigravity",
      client: "antigravity",
      scopes: ["inspect", "prompt"]
    });
    assert.equal(record.lastUsedAt, null);

    const store2 = createKeyStore(storePath);
    const badAuth = await store2.verifyAndTouch(`${KEY_PREFIX}wrong_key_1234567890`, "inspect");
    assert.equal(badAuth.valid, false);
    const afterBad = await store2.load();
    assert.equal(afterBad[0].lastUsedAt, null);

    const goodAuth = await store2.verifyAndTouch(plaintextKey, "prompt");
    assert.equal(goodAuth.valid, true);
    assert.ok(typeof goodAuth.record.lastUsedAt === "string");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("corrupted JSON, unsupported schema version, and duplicate records throw KEYSTORE_CORRUPTED", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-corrupt-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const store = createKeyStore(storePath);

    await fs.writeFile(storePath, "{not valid json", "utf8");
    await assert.rejects(
      () => store.load(),
      (err) => err instanceof KeyStoreError && err.code === "KEYSTORE_CORRUPTED"
    );

    await fs.writeFile(storePath, JSON.stringify({ version: 99, keys: [] }), "utf8");
    await assert.rejects(
      () => store.load(),
      (err) => err instanceof KeyStoreError && err.code === "KEYSTORE_CORRUPTED"
    );

    const { record } = await generateConnectKey({ client: "claude" });
    await fs.writeFile(storePath, JSON.stringify({ version: 1, keys: [record, record] }), "utf8");
    await assert.rejects(
      () => store.load(),
      (err) => err instanceof KeyStoreError && err.code === "KEYSTORE_CORRUPTED"
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("concurrent key updates in one process do not overwrite each other", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-concurrent-"));
  try {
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
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("real multi-process child processes create keys concurrently without losing records", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-multiprocess-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const keyStoreModuleUrl = new URL("../keyStore.mjs", import.meta.url).href;
    const script = `
      import { createKeyStore } from ${JSON.stringify(keyStoreModuleUrl)};
      const store = createKeyStore(${JSON.stringify(storePath)});
      const client = process.argv[1];
      await store.createKey({ name: "Proc " + client, client });
    `;

    const runChild = (client) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script, client], {
          stdio: ["ignore", "pipe", "pipe"]
        });
        let stderr = "";
        child.stderr.on("data", (d) => { stderr += d.toString(); });
        child.on("exit", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Child exited with ${code}: ${stderr}`));
        });
      });

    await Promise.all([
      runChild("antigravity"),
      runChild("claude"),
      runChild("chatgpt"),
      runChild("gemini")
    ]);

    const store = createKeyStore(storePath);
    const loaded = await store.load();
    assert.equal(loaded.length, 4);

    const files = await fs.readdir(tmpDir);
    assert.equal(files.some((f) => f.endsWith(".lock") || f.endsWith(".tmp")), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("lock timeout throws KEYSTORE_LOCK_TIMEOUT when active lock is held", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-lock-timeout-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const lockDir = `${storePath}.lock`;
    await fs.mkdir(lockDir, { recursive: true });

    const store = createKeyStore(storePath, { lockTimeoutMs: 150, staleMs: 10000 });
    await assert.rejects(
      () => store.load(),
      (err) => err instanceof KeyStoreError && err.code === "KEYSTORE_LOCK_TIMEOUT"
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("lock is released after an error so subsequent operations succeed", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-lock-err-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const store = createKeyStore(storePath, { lockTimeoutMs: 500 });

    await assert.rejects(() => store.regenerateKey("nonexistent-id"), Error);
    const { record } = await store.createKey({ name: "AfterError", client: "gemini" });
    assert.equal(record.client, "gemini");
    const acl = store.getLastAclStatus();
    assert.equal(typeof acl.applied, "boolean");
    assert.equal(typeof acl.reason, "string");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("two independent key-store instances access the same file safely", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-two-stores-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const storeA = createKeyStore(storePath);
    const storeB = createKeyStore(storePath);

    await Promise.all([
      storeA.createKey({ name: "Store A1", client: "antigravity" }),
      storeB.createKey({ name: "Store B1", client: "claude" }),
      storeA.createKey({ name: "Store A2", client: "chatgpt" }),
      storeB.createKey({ name: "Store B2", client: "gemini" })
    ]);

    const loaded = await storeA.load();
    assert.equal(loaded.length, 4);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("proper-lockfile recovers stale lock after crashed process", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-stale-proper-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const lockDir = `${storePath}.lock`;
    await fs.mkdir(lockDir, { recursive: true });
    // Backdate lock directory mtime beyond staleMs (100ms)
    const past = new Date(Date.now() - 5000);
    await fs.utimes(lockDir, past, past);

    const store = createKeyStore(storePath, { lockTimeoutMs: 1000, staleMs: 100 });
    const { record } = await store.createKey({ name: "Recovered", client: "ollama" });
    assert.equal(record.client, "ollama");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
