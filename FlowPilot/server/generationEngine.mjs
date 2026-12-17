// FlowPilot Phase 3A Hardened: Generation Execution Foundation
// Manages generation job lifecycle, ownership, idempotency, request fingerprinting,
// state machine transitions, capability validation, and optional persistent storage.

import crypto from "node:crypto";
import { createGenerationRequest, validateGenerationRequest } from "../controller.js";

export const JOB_STATES = Object.freeze({
  QUEUED: "queued",
  VALIDATING: "validating",
  AWAITING_CONFIRMATION: "awaiting_confirmation",
  READY: "ready",
  SUBMITTING: "submitting",
  GENERATING: "generating",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELLED: "cancelled",
  TIMED_OUT: "timed_out"
});

export const ALLOWED_TRANSITIONS = Object.freeze({
  [JOB_STATES.QUEUED]: [JOB_STATES.VALIDATING, JOB_STATES.CANCELLED, JOB_STATES.FAILED],
  [JOB_STATES.VALIDATING]: [JOB_STATES.AWAITING_CONFIRMATION, JOB_STATES.READY, JOB_STATES.FAILED],
  [JOB_STATES.AWAITING_CONFIRMATION]: [JOB_STATES.READY, JOB_STATES.CANCELLED, JOB_STATES.TIMED_OUT],
  [JOB_STATES.READY]: [JOB_STATES.SUBMITTING, JOB_STATES.CANCELLED, JOB_STATES.FAILED],
  [JOB_STATES.SUBMITTING]: [JOB_STATES.GENERATING, JOB_STATES.FAILED, JOB_STATES.TIMED_OUT],
  [JOB_STATES.GENERATING]: [JOB_STATES.COMPLETED, JOB_STATES.FAILED, JOB_STATES.TIMED_OUT],
  [JOB_STATES.COMPLETED]: [],
  [JOB_STATES.FAILED]: [],
  [JOB_STATES.CANCELLED]: [],
  [JOB_STATES.TIMED_OUT]: []
});

const IDEMPOTENCY_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

export class GenerationError extends Error {
  constructor(message, code, statusCode = 400) {
    super(message);
    this.name = "GenerationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function computeRequestFingerprint(request) {
  const canonical = JSON.stringify({
    type: request.type,
    prompt: request.prompt,
    model: request.model,
    aspectRatio: request.aspectRatio,
    resolution: request.resolution,
    duration: request.duration,
    outputCount: request.outputCount,
    referenceAssets: request.referenceAssets
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export function createGenerationEngine({ flowProvider = null, jobStore = null } = {}) {
  const jobs = new Map();
  const idempotencyIndex = new Map(); // scopedKey -> { jobId, fingerprint }

  const persistSnapshot = async () => {
    if (!jobStore) return;
    await jobStore.save({
      jobs: [...jobs.values()],
      idempotency: [...idempotencyIndex.entries()].map(([key, val]) => ({ key, ...val }))
    });
  };

  const transition = (job, nextState, extra = {}) => {
    const allowed = ALLOWED_TRANSITIONS[job.state] || [];
    if (!allowed.includes(nextState)) {
      throw new GenerationError(
        `Invalid job state transition from "${job.state}" to "${nextState}".`,
        "INVALID_STATE_TRANSITION",
        409
      );
    }
    job.state = nextState;
    job.updatedAt = new Date().toISOString();
    Object.assign(job, extra);
    return job;
  };

  const assertOwnership = (job, ownerKeyId) => {
    if (ownerKeyId && job.ownerKeyId && job.ownerKeyId !== ownerKeyId) {
      throw new GenerationError("You do not have permission to access this generation job.", "FORBIDDEN", 403);
    }
  };

  return {
    async init() {
      if (!jobStore) return;
      const loaded = await jobStore.load();
      jobs.clear();
      idempotencyIndex.clear();
      for (const job of loaded.jobs) {
        jobs.set(job.id, job);
      }
      for (const entry of loaded.idempotency) {
        idempotencyIndex.set(entry.key, { jobId: entry.jobId, fingerprint: entry.fingerprint });
      }
    },

    async createJob(
      input = {},
      { ownerKeyId = null, client = "unknown", clientName = "Unknown", idempotencyKey = null } = {}
    ) {
      let scopedIdempotencyKey = null;
      if (idempotencyKey !== null && idempotencyKey !== undefined && idempotencyKey !== "") {
        if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_REGEX.test(idempotencyKey)) {
          throw new GenerationError(
            "Invalid idempotencyKey. Must be 1-128 characters of [A-Za-z0-9._:-].",
            "INVALID_REQUEST",
            400
          );
        }
        scopedIdempotencyKey = `${ownerKeyId || client}:${idempotencyKey}`;
      }

      const request = createGenerationRequest(input);
      const fingerprint = computeRequestFingerprint(request);

      if (scopedIdempotencyKey && idempotencyIndex.has(scopedIdempotencyKey)) {
        const existingEntry = idempotencyIndex.get(scopedIdempotencyKey);
        if (existingEntry.fingerprint !== fingerprint) {
          throw new GenerationError(
            "Idempotency key reused with different request parameters.",
            "DUPLICATE_SUBMISSION",
            409
          );
        }
        throw new GenerationError(
          `Duplicate submission for idempotencyKey "${idempotencyKey}" (existing job: ${existingEntry.jobId}).`,
          "DUPLICATE_SUBMISSION",
          409
        );
      }

      let liveCapabilities = null;
      if (flowProvider?.getCapabilities) {
        try {
          const capRes = await flowProvider.getCapabilities();
          if (capRes?.available && capRes.capabilities) {
            liveCapabilities = capRes.capabilities;
          }
        } catch {
          throw new GenerationError("Unable to query Google Flow capabilities.", "CAPABILITY_UNAVAILABLE", 503);
        }
      }

      const validation = validateGenerationRequest(request, liveCapabilities);
      if (!validation.valid) {
        // Failed validation does NOT reserve the idempotency key.
        throw new GenerationError(validation.errors.join(" "), "INVALID_GENERATION_REQUEST", 400);
      }

      const now = new Date().toISOString();
      const job = {
        id: crypto.randomUUID(),
        ownerKeyId,
        client,
        clientName,
        state: JOB_STATES.QUEUED,
        request: structuredClone(request),
        requestFingerprint: fingerprint,
        createdAt: now,
        updatedAt: now,
        confirmedAt: null,
        requiresReconciliation: false,
        result: null,
        error: null
      };

      jobs.set(job.id, job);
      if (scopedIdempotencyKey) {
        idempotencyIndex.set(scopedIdempotencyKey, { jobId: job.id, fingerprint });
      }

      transition(job, JOB_STATES.VALIDATING);
      if (request.requireConfirmation) {
        transition(job, JOB_STATES.AWAITING_CONFIRMATION);
      } else {
        transition(job, JOB_STATES.READY);
      }

      await persistSnapshot();
      return structuredClone(job);
    },

    async confirmJob(jobId, ownerKeyId = null) {
      const job = jobs.get(jobId);
      if (!job) {
        throw new GenerationError(`Generation job "${jobId}" not found.`, "JOB_NOT_FOUND", 404);
      }
      assertOwnership(job, ownerKeyId);
      transition(job, JOB_STATES.READY, { confirmedAt: new Date().toISOString() });
      await persistSnapshot();
      return structuredClone(job);
    },

    async cancelJob(jobId, ownerKeyId = null) {
      const job = jobs.get(jobId);
      if (!job) {
        throw new GenerationError(`Generation job "${jobId}" not found.`, "JOB_NOT_FOUND", 404);
      }
      assertOwnership(job, ownerKeyId);
      transition(job, JOB_STATES.CANCELLED);
      await persistSnapshot();
      return structuredClone(job);
    },

    getJob(jobId, ownerKeyId = null) {
      const job = jobs.get(jobId);
      if (!job) {
        throw new GenerationError(`Generation job "${jobId}" not found.`, "JOB_NOT_FOUND", 404);
      }
      assertOwnership(job, ownerKeyId);
      return structuredClone(job);
    },

    async transitionJob(jobId, nextState, extra = {}) {
      const job = jobs.get(jobId);
      if (!job) {
        throw new GenerationError(`Generation job "${jobId}" not found.`, "JOB_NOT_FOUND", 404);
      }
      transition(job, nextState, extra);
      await persistSnapshot();
      return structuredClone(job);
    }
  };
}
