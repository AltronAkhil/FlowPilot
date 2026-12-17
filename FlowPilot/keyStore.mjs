// FlowPilot Phase 2D.2: Hardened Persistent Connect Key Storage (Node.js)
// Stores only hashed key records and metadata on disk using atomic writes,
// cross-process lockfiles, strict corruption/permission error handling, and
// best-effort Windows user-only ACL restriction.

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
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

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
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
  { lockTimeoutMs = 5000, pollIntervalMs = 25 } = {}
) {
  let lockChain = Promise.resolve();
  const lockPath = `${filePath}.lock`;
  const recoverLockPath = `${lockPath}.recover`;

  const acquireCrossProcessLock = async () => {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });

    const token = crypto.randomUUID();
    const deadline = Date.now() + lockTimeoutMs;

    while (true) {
      try {
        const handle = await fs.open(lockPath, "wx", 0o600);
        try {
          await handle.writeFile(
            JSON.stringify({
              pid: process.pid,
              hostname: os.hostname(),
              createdAt: Date.now(),
              token
            }),
            "utf8"
          );
        } finally {
          await handle.close();
        }
        return token;
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;

        // Only recover a lock if its owning local process is confirmed dead.
        // Use an atomic recovery meta-lock and re-verify exact token+pid to prevent TOCTOU races.
        try {
          const raw = await fs.readFile(lockPath, "utf8");
          const info = JSON.parse(raw);
          const sameHost = !info?.hostname || info.hostname === os.hostname();
          const hasValidPid = Number.isInteger(info?.pid) && info.pid > 0;
          if (sameHost && hasValidPid && !isProcessAlive(info.pid)) {
            let recoverHandle = null;
            const recoverToken = crypto.randomUUID();
            try {
              try {
                recoverHandle = await fs.open(recoverLockPath, "wx", 0o600);
              } catch (recErr) {
                if (recErr?.code === "EEXIST") {
                  const recRaw = await fs.readFile(recoverLockPath, "utf8").catch(() => "");
                  const recInfo = recRaw ? JSON.parse(recRaw) : null;
                  const recSameHost = !recInfo?.hostname || recInfo.hostname === os.hostname();
                  const recValidPid = Number.isInteger(recInfo?.pid) && recInfo.pid > 0;
                  if (recSameHost && recValidPid && !isProcessAlive(recInfo.pid)) {
                    await fs.unlink(recoverLockPath).catch(() => {});
                    recoverHandle = await fs.open(recoverLockPath, "wx", 0o600);
                  }
                }
              }

              if (recoverHandle) {
                try {
                  await recoverHandle.writeFile(
                    JSON.stringify({
                      pid: process.pid,
                      hostname: os.hostname(),
                      createdAt: Date.now(),
                      token: recoverToken
                    }),
                    "utf8"
                  );
                } finally {
                  await recoverHandle.close().catch(() => {});
                }

                const recheckRaw = await fs.readFile(lockPath, "utf8");
                const recheckInfo = JSON.parse(recheckRaw);
                if (recheckInfo?.token === info.token && recheckInfo?.pid === info.pid) {
                  await fs.unlink(lockPath).catch(() => {});
                }
              }
            } catch {
              // Another process is recovering or lock already changed; do not steal
            } finally {
              if (recoverHandle) {
                try {
                  const recRaw = await fs.readFile(recoverLockPath, "utf8");
                  const recInfo = JSON.parse(recRaw);
                  if (recInfo?.token === recoverToken && recInfo?.pid === process.pid) {
                    await fs.unlink(recoverLockPath).catch(() => {});
                  }
                } catch {
                  // Already removed
                }
              }
            }
            continue;
          }
        } catch {
          // Lock file may be mid-write or unreadable; do not steal, wait and retry
        }

        if (Date.now() >= deadline) {
          throw new KeyStoreError(
            `Timed out waiting for key store lock at "${lockPath}".`,
            "KEYSTORE_LOCK_TIMEOUT"
          );
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
    }
  };

  const releaseCrossProcessLock = async (token) => {
    try {
      const raw = await fs.readFile(lockPath, "utf8");
      const info = JSON.parse(raw);
      if (info?.token === token && info?.pid === process.pid) {
        await fs.unlink(lockPath).catch(() => {});
      }
    } catch {
      // Lock already removed
    }
  };

  const withLock = (fn) => {
    const next = lockChain.then(async () => {
      const token = await acquireCrossProcessLock();
      try {
        return await fn();
      } finally {
        await releaseCrossProcessLock(token);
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

  let lastAclStatus = { applied: false, reason: "not_written_yet" };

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
