// FlowPilot Phase 3A Hardening: Persistent Generation Job & Idempotency Store
// Uses `proper-lockfile` for cross-process locking and atomic temp-file writes with fsync.

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import lockfile from "proper-lockfile";

export class JobStoreError extends Error {
  constructor(message, code = "PERSISTENCE_ERROR", cause = null) {
    super(message);
    this.name = "JobStoreError";
    this.code = code;
    if (cause) this.cause = cause;
  }
}

export function getDefaultJobStorePath() {
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    return path.join(localAppData, "FlowPilot", "generation-jobs.json");
  }
  return path.join(os.homedir(), ".flowpilot", "generation-jobs.json");
}

export function createJobStore(
  filePath = getDefaultJobStorePath(),
  { lockTimeoutMs = 5000, staleMs = 10000 } = {}
) {
  let lockChain = Promise.resolve();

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
          retries: { retries: retryCount, minTimeout: 25, maxTimeout: 50 }
        });
      } catch (err) {
        if (err?.code === "ELOCKED") {
          throw new JobStoreError("Timed out waiting for job store lock.", "PERSISTENCE_ERROR", err);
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

  const readUnsafe = async () => {
    let raw;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return { jobs: [], idempotency: [] };
      throw new JobStoreError("Failed to read job store.", "PERSISTENCE_ERROR", err);
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new JobStoreError("Job store contains invalid JSON. Original file preserved.", "PERSISTENCE_ERROR", err);
    }

    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.jobs) || !Array.isArray(parsed.idempotency)) {
      throw new JobStoreError("Job store has invalid schema. Original file preserved.", "PERSISTENCE_ERROR");
    }

    // Mark interrupted submitting/generating jobs as requiring reconciliation on restart
    const recoveredJobs = parsed.jobs.map((job) => {
      if (job && (job.state === "submitting" || job.state === "generating")) {
        return { ...job, requiresReconciliation: true };
      }
      return job;
    });

    return { jobs: recoveredJobs, idempotency: parsed.idempotency };
  };

  const writeUnsafe = async ({ jobs, idempotency }) => {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`;
    const payload = JSON.stringify({ version: 1, jobs, idempotency }, null, 2);

    try {
      const handle = await fs.open(tmpPath, "w", 0o600);
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw new JobStoreError("Failed to write job store.", "PERSISTENCE_ERROR", err);
    }
  };

  return {
    filePath,
    load() {
      return withLock(() => readUnsafe());
    },
    save(data) {
      return withLock(() => writeUnsafe(data));
    }
  };
}
