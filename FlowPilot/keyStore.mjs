// FlowPilot Phase 2D: Persistent Connect Key Storage (Node.js)
// Stores only hashed key records and metadata on disk using atomic writes
// and an in-process mutex queue to prevent concurrent overwrites.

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
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : parsed?.keys;
      if (!Array.isArray(list)) return [];
      return list.filter(isValidKeyRecord);
    } catch (err) {
      if (err?.code === "ENOENT") return [];
      // Corrupted JSON or unreadable structure: recover gracefully with empty list.
      return [];
    }
  };

  const writeRecordsUnsafe = async (records) => {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify({ version: 1, keys: records }, null, 2);
    await fs.writeFile(tmpPath, payload, "utf8");
    await fs.rename(tmpPath, filePath);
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
