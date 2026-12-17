// FlowPilot Phase 2D.1: Hardened Persistent Connect Key Storage (Node.js)
// Stores only hashed key records and metadata on disk using atomic writes,
// strict corruption/permission error handling, and an async mutex queue.

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  generateConnectKey,
  verifyConnectKey,
  revokeConnectKey,
  regenerateConnectKey,
  touchConnectKey,
  isValidKeyRecord
} from "./connectKeys.js";

export class KeyStoreError extends Error {
  constructor(message, code, cause = null) {
    super(message);
    this.name = "KeyStoreError";
    this.code = code;
    if (cause) this.cause = cause;
  }
}

export function getDefaultKeyStorePath() {
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    return path.join(localAppData, "FlowPilot", "connect-keys.json");
  }
  return path.join(os.homedir(), ".flowpilot", "connect-keys.json");
}

export function createKeyStore(filePath = getDefaultKeyStorePath()) {
  let lockChain = Promise.resolve();

  const withLock = (fn) => {
    const next = lockChain.then(fn, fn);
    lockChain = next.catch(() => {});
    return next;
  };

  const readRecordsUnsafe = async () => {
    let raw;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return [];
      if (err?.code === "EACCES" || err?.code === "EPERM") {
        throw new KeyStoreError(
          `Permission denied reading key store at "${filePath}".`,
          "KEYSTORE_ACCESS_DENIED",
          err
        );
      }
      throw err;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new KeyStoreError(
        `Key store at "${filePath}" contains invalid JSON. Original file preserved for recovery.`,
        "KEYSTORE_CORRUPTED",
        err
      );
    }

    const list = Array.isArray(parsed) ? parsed : parsed?.keys;
    if (!Array.isArray(list)) {
      throw new KeyStoreError(
        `Key store at "${filePath}" has an invalid schema. Original file preserved for recovery.`,
        "KEYSTORE_CORRUPTED"
      );
    }

    for (const item of list) {
      if (!isValidKeyRecord(item)) {
        throw new KeyStoreError(
          `Key store at "${filePath}" contains a malformed key record. Original file preserved for recovery.`,
          "KEYSTORE_CORRUPTED"
        );
      }
    }

    return list;
  };

  const writeRecordsUnsafe = async (records) => {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify({ version: 1, keys: records }, null, 2);

    try {
      await fs.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      if (err?.code === "EACCES" || err?.code === "EPERM") {
        throw new KeyStoreError(
          `Permission denied writing key store at "${filePath}".`,
          "KEYSTORE_ACCESS_DENIED",
          err
        );
      }
      throw err;
    }
  };

  return {
    filePath,

    load() {
      return withLock(() => readRecordsUnsafe());
    },

    createKey(options) {
      return withLock(async () => {
        const records = await readRecordsUnsafe();
        const { record, plaintextKey } = await generateConnectKey(options);
        await writeRecordsUnsafe([record, ...records]);
        return { record, plaintextKey };
      });
    },

    verifyAndTouch(plaintextKey, requiredScope = null) {
      return withLock(async () => {
        const records = await readRecordsUnsafe();
        const result = await verifyConnectKey(plaintextKey, records, requiredScope);
        if (!result.valid) {
          return result;
        }
        const updated = touchConnectKey(records, result.record.id);
        await writeRecordsUnsafe(updated);
        const updatedRecord = updated.find((r) => r.id === result.record.id) || result.record;
        return { valid: true, reason: "ok", record: updatedRecord };
      });
    },

    revokeKey(id) {
      return withLock(async () => {
        const records = await readRecordsUnsafe();
        const updated = revokeConnectKey(records, id);
        await writeRecordsUnsafe(updated);
        return updated.find((r) => r.id === id) || null;
      });
    },

    regenerateKey(id) {
      return withLock(async () => {
        const records = await readRecordsUnsafe();
        const { records: updated, record, plaintextKey } = await regenerateConnectKey(records, id);
        await writeRecordsUnsafe(updated);
        return { record, plaintextKey };
      });
    }
  };
}
