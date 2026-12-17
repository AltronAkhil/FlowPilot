// FlowPilot Phase 2D Final: Persistent Connect Key Storage (Node.js)
// Uses `proper-lockfile` for cross-process locking, atomic temp-file writes with fsync,
// strict schema/record validation, and Windows ACL status reporting.

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";
import {
  generateConnectKey,
  verifyConnectKey,
  revokeConnectKey,
  regenerateConnectKey,
  touchConnectKey,
  isValidKeyRecord
} from "./connectKeys.js";

const execFileAsync = promisify(execFile);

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

async function restrictWindowsAclBestEffort(targetPath) {
  if (process.platform !== "win32") {
    return { applied: false, reason: "non_windows_platform" };
  }
  const username = process.env.USERNAME;
  if (!username) {
    return { applied: false, reason: "missing_username" };
  }
  try {
    await execFileAsync("icacls", [
      targetPath,
      "/inheritance:r",
      "/grant:r",
      `${username}:(F)`
    ]);
    return { applied: true, reason: "ok" };
  } catch (err) {
    return { applied: false, reason: err?.code || "icacls_failed" };
  }
}

export function createKeyStore(
  filePath = getDefaultKeyStorePath(),
  { lockTimeoutMs = 5000, staleMs = 10000 } = {}
) {
  let lockChain = Promise.resolve();
  let lastAclStatus = { applied: false, reason: "not_written_yet" };

  const withLock = (fn) => {
    const next = lockChain.then(async () => {
      const dir = path.dirname(filePath);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });

      const retryCount = Math.max(0, Math.floor(lockTimeoutMs / 50));
      let release;
      try {
        release = await lockfile.lock(filePath, {
          realpath: false,
          stale: staleMs,
          retries: {
            retries: retryCount,
            minTimeout: 25,
            maxTimeout: 50
          }
        });
      } catch (err) {
        if (err?.code === "ELOCKED") {
          throw new KeyStoreError(
            `Timed out waiting for key store lock at "${filePath}.lock".`,
            "KEYSTORE_LOCK_TIMEOUT",
            err
          );
        }
        throw err;
      }

      try {
        return await fn();
      } finally {
        await release().catch(() => {});
      }
    });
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

    if (!Array.isArray(parsed) && parsed?.version !== undefined && parsed.version !== 1) {
      throw new KeyStoreError(
        `Key store at "${filePath}" has unsupported schema version. Original file preserved for recovery.`,
        "KEYSTORE_CORRUPTED"
      );
    }

    const list = Array.isArray(parsed) ? parsed : parsed?.keys;
    if (!Array.isArray(list)) {
      throw new KeyStoreError(
        `Key store at "${filePath}" has an invalid schema. Original file preserved for recovery.`,
        "KEYSTORE_CORRUPTED"
      );
    }

    const seenIds = new Set();
    const seenHashes = new Set();
    for (const item of list) {
      if (!isValidKeyRecord(item)) {
        throw new KeyStoreError(
          `Key store at "${filePath}" contains a malformed key record. Original file preserved for recovery.`,
          "KEYSTORE_CORRUPTED"
        );
      }
      if (seenIds.has(item.id) || seenHashes.has(item.keyHash)) {
        throw new KeyStoreError(
          `Key store at "${filePath}" contains duplicate key records. Original file preserved for recovery.`,
          "KEYSTORE_CORRUPTED"
        );
      }
      seenIds.add(item.id);
      seenHashes.add(item.keyHash);
    }

    return list;
  };

  const writeRecordsUnsafe = async (records) => {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`;
    const payload = JSON.stringify({ version: 1, keys: records }, null, 2);

    try {
      const handle = await fs.open(tmpPath, "w", 0o600);
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmpPath, filePath);
      lastAclStatus = await restrictWindowsAclBestEffort(filePath);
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
    getLastAclStatus: () => ({ ...lastAclStatus }),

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
      if (typeof id !== "string" || !id.trim()) {
        return Promise.reject(new TypeError("id must be a non-empty string."));
      }
      return withLock(async () => {
        const records = await readRecordsUnsafe();
        const updated = revokeConnectKey(records, id);
        await writeRecordsUnsafe(updated);
        return updated.find((r) => r.id === id) || null;
      });
    },

    regenerateKey(id) {
      if (typeof id !== "string" || !id.trim()) {
        return Promise.reject(new TypeError("id must be a non-empty string."));
      }
      return withLock(async () => {
        const records = await readRecordsUnsafe();
        const { records: updated, record, plaintextKey } = await regenerateConnectKey(records, id);
        await writeRecordsUnsafe(updated);
        return { record, plaintextKey };
      });
    }
  };
}
