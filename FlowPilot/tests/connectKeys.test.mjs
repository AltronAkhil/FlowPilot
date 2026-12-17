import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  KEY_PREFIX,
  DEFAULT_SCOPES,
  generateConnectKey,
  verifyConnectKey,
  revokeConnectKey,
  regenerateConnectKey,
  touchConnectKey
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

test("expired keys are rejected and invalid expiresAt throws", async () => {
  await assert.rejects(
    () => generateConnectKey({ client: "chatgpt", expiresAt: "tomorrow" }),
    TypeError
  );
  await assert.rejects(
    () => generateConnectKey({ client: "chatgpt", expiresAt: "2026-12-31" }),
    TypeError
  );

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

test("corrupted storage throws KeyStoreError and preserves original file", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-corrupt-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const corruptContent = "{not valid json";
    await fs.writeFile(storePath, corruptContent, "utf8");

    const store = createKeyStore(storePath);
    await assert.rejects(
      () => store.load(),
      (err) => err instanceof KeyStoreError && err.code === "KEYSTORE_CORRUPTED"
    );
    await assert.rejects(
      () => store.createKey({ client: "claude" }),
      (err) => err instanceof KeyStoreError && err.code === "KEYSTORE_CORRUPTED"
    );

    const preserved = await fs.readFile(storePath, "utf8");
    assert.equal(preserved, corruptContent);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("malformed key record in storage throws KeyStoreError", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-malformed-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    await fs.writeFile(storePath, JSON.stringify({ version: 1, keys: [{ id: "bad" }] }), "utf8");

    const store = createKeyStore(storePath);
    await assert.rejects(
      () => store.load(),
      (err) => err instanceof KeyStoreError && err.code === "KEYSTORE_CORRUPTED"
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("incomplete main lock fails closed with KEYSTORE_LOCK_TIMEOUT", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-incomplete-lock-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const lockPath = `${storePath}.lock`;
    await fs.writeFile(lockPath, "{incomplete", "utf8");

    const store = createKeyStore(storePath, { lockTimeoutMs: 120, pollIntervalMs: 20 });
    await assert.rejects(
      () => store.createKey({ name: "ShouldFailClosed", client: "claude" }),
      (err) => err instanceof KeyStoreError && err.code === "KEYSTORE_LOCK_TIMEOUT"
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("abandoned recovery lock from dead process is safely recovered", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-dead-recover-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const lockPath = `${storePath}.lock`;
    const recoverLockPath = `${lockPath}.recover`;
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: 999999, hostname: os.hostname(), createdAt: Date.now(), token: "dead-main" }),
      "utf8"
    );
    await fs.writeFile(
      recoverLockPath,
      JSON.stringify({ pid: 999998, hostname: os.hostname(), createdAt: Date.now(), token: "dead-recover" }),
      "utf8"
    );

    const store = createKeyStore(storePath, { lockTimeoutMs: 1000, pollIntervalMs: 20 });
    const { record } = await store.createKey({ name: "RecoveredAll", client: "antigravity" });
    assert.equal(record.client, "antigravity");

    const files = await fs.readdir(tmpDir);
    assert.equal(files.some((f) => f.endsWith(".lock") || f.endsWith(".recover") || f.endsWith(".tmp")), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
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

    const files = await fs.readdir(tmpDir);
    assert.equal(files.some((f) => f.endsWith(".tmp")), false);
    assert.equal(files.some((f) => f.endsWith(".lock")), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("lock timeout throws KEYSTORE_LOCK_TIMEOUT when active lock is held", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-lock-timeout-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const lockPath = `${storePath}.lock`;
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "other-active-token" }),
      "utf8"
    );

    const store = createKeyStore(storePath, { lockTimeoutMs: 120, pollIntervalMs: 20 });
    await assert.rejects(
      () => store.load(),
      (err) => err instanceof KeyStoreError && err.code === "KEYSTORE_LOCK_TIMEOUT"
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("old lock held by a live process is NOT stolen", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-live-old-lock-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const lockPath = `${storePath}.lock`;
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, hostname: os.hostname(), createdAt: Date.now() - 60000, token: "live-old-token" }),
      "utf8"
    );

    const store = createKeyStore(storePath, { lockTimeoutMs: 120, pollIntervalMs: 20 });
    await assert.rejects(
      () => store.createKey({ name: "ShouldTimeout", client: "ollama" }),
      (err) => err instanceof KeyStoreError && err.code === "KEYSTORE_LOCK_TIMEOUT"
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("dead-process lock is recovered safely", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-dead-lock-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const lockPath = `${storePath}.lock`;
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: 999999, hostname: os.hostname(), createdAt: Date.now(), token: "dead-token" }),
      "utf8"
    );

    const store = createKeyStore(storePath, { lockTimeoutMs: 1000, pollIntervalMs: 20 });
    const { record } = await store.createKey({ name: "Recovered", client: "ollama" });
    assert.equal(record.client, "ollama");
    const acl = store.getLastAclStatus();
    assert.equal(typeof acl.applied, "boolean");
    assert.equal(typeof acl.reason, "string");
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
    assert.equal(files.some((f) => f.endsWith(".lock")), false);
    assert.equal(files.some((f) => f.endsWith(".tmp")), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("two processes competing to recover the same dead lock both succeed safely", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-race-recover-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const lockPath = `${storePath}.lock`;
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: 999999, hostname: os.hostname(), createdAt: Date.now(), token: "dead-race-token" }),
      "utf8"
    );

    const keyStoreModuleUrl = new URL("../keyStore.mjs", import.meta.url).href;
    const script = `
      import { createKeyStore } from ${JSON.stringify(keyStoreModuleUrl)};
      const store = createKeyStore(${JSON.stringify(storePath)}, { lockTimeoutMs: 2000, pollIntervalMs: 15 });
      const client = process.argv[1];
      await store.createKey({ name: "Race " + client, client });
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

    await Promise.all([runChild("antigravity"), runChild("claude")]);

    const store = createKeyStore(storePath);
    const loaded = await store.load();
    assert.equal(loaded.length, 2);

    const files = await fs.readdir(tmpDir);
    assert.equal(files.some((f) => f.endsWith(".lock") || f.endsWith(".recover")), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("lock is released after an error so subsequent operations succeed", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-lock-err-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const store = createKeyStore(storePath, { lockTimeoutMs: 500, pollIntervalMs: 20 });

    await assert.rejects(() => store.regenerateKey("nonexistent-id"), Error);
    const { record } = await store.createKey({ name: "AfterError", client: "gemini" });
    assert.equal(record.client, "gemini");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("invalid metadata fields in stored record throw KEYSTORE_CORRUPTED", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-bad-meta-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const badRecord = {
      id: "123",
      name: "Test",
      client: "claude",
      keyHash: "a".repeat(64),
      scopes: ["inspect"],
      createdAt: "not-a-timestamp",
      lastUsedAt: null,
      revokedAt: null,
      expiresAt: null
    };
    await fs.writeFile(storePath, JSON.stringify({ version: 1, keys: [badRecord] }), "utf8");

    const store = createKeyStore(storePath);
    await assert.rejects(
      () => store.load(),
      (err) => err instanceof KeyStoreError && err.code === "KEYSTORE_CORRUPTED"
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("incomplete main lock fails closed with KEYSTORE_LOCK_TIMEOUT", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-incomplete-lock-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const lockPath = `${storePath}.lock`;
    await fs.writeFile(lockPath, "{incomplete", "utf8");

    const store = createKeyStore(storePath, { lockTimeoutMs: 120, pollIntervalMs: 20 });
    await assert.rejects(
      () => store.createKey({ name: "ShouldFailClosed", client: "claude" }),
      (err) => err instanceof KeyStoreError && err.code === "KEYSTORE_LOCK_TIMEOUT"
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("abandoned recovery lock from dead process is safely recovered", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-dead-recover-"));
  try {
    const storePath = path.join(tmpDir, "connect-keys.json");
    const lockPath = `${storePath}.lock`;
    const recoverLockPath = `${lockPath}.recover`;
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: 999999, hostname: os.hostname(), createdAt: Date.now(), token: "dead-main" }),
      "utf8"
    );
    await fs.writeFile(
      recoverLockPath,
      JSON.stringify({ pid: 999998, hostname: os.hostname(), createdAt: Date.now(), token: "dead-recover" }),
      "utf8"
    );

    const store = createKeyStore(storePath, { lockTimeoutMs: 1000, pollIntervalMs: 20 });
    const { record } = await store.createKey({ name: "RecoveredAll", client: "antigravity" });
    assert.equal(record.client, "antigravity");

    const files = await fs.readdir(tmpDir);
    assert.equal(files.some((f) => f.endsWith(".lock") || f.endsWith(".recover") || f.endsWith(".tmp")), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
