// FlowPilot Phase 3A: Generation Execution Foundation
// Manages generation job lifecycle, state machine transitions, validation against
// live discovered capabilities, confirmation workflow, and duplicate prevention.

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

export class GenerationError extends Error {
  constructor(message, code, statusCode = 400) {
    super(message);
    this.name = "GenerationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function createGenerationEngine({ flowProvider = null } = {}) {
  const jobs = new Map();
  const idempotencyIndex = new Map();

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

  return {
    async createJob(input = {}, { client = "unknown", idempotencyKey = null } = {}) {
      if (idempotencyKey && idempotencyIndex.has(idempotencyKey)) {
        const existingId = idempotencyIndex.get(idempotencyKey);
        const existing = jobs.get(existingId);
        if (existing) {
          throw new GenerationError(
            `Duplicate submission for idempotencyKey "${idempotencyKey}" (existing job: ${existingId}).`,
            "DUPLICATE_SUBMISSION",
            409
          );
        }
      }

      const request = createGenerationRequest(input);
      const job = {
        id: crypto.randomUUID(),
        client,
        state: JOB_STATES.QUEUED,
        request,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        confirmedAt: null,
        result: null,
        error: null
      };
      jobs.set(job.id, job);
      if (idempotencyKey) {
        idempotencyIndex.set(idempotencyKey, job.id);
      }

      transition(job, JOB_STATES.VALIDATING);

      let liveCapabilities = null;
      if (flowProvider?.getCapabilities) {
        const capRes = await flowProvider.getCapabilities();
        if (capRes?.available && capRes.capabilities) {
          liveCapabilities = capRes.capabilities;
        }
      }

      const validation = validateGenerationRequest(request, liveCapabilities);
      if (!validation.valid) {
        transition(job, JOB_STATES.FAILED, { error: validation.errors.join(" ") });
        throw new GenerationError(validation.errors.join(" "), "INVALID_GENERATION_REQUEST", 400);
      }

      if (request.requireConfirmation) {
        transition(job, JOB_STATES.AWAITING_CONFIRMATION);
      } else {
        transition(job, JOB_STATES.READY);
      }

      return { ...job };
    },

    confirmJob(jobId) {
      const job = jobs.get(jobId);
      if (!job) {
        throw new GenerationError(`Generation job "${jobId}" not found.`, "JOB_NOT_FOUND", 404);
      }
      transition(job, JOB_STATES.READY, { confirmedAt: new Date().toISOString() });
      return { ...job };
    },

    cancelJob(jobId) {
      const job = jobs.get(jobId);
      if (!job) {
        throw new GenerationError(`Generation job "${jobId}" not found.`, "JOB_NOT_FOUND", 404);
      }
      transition(job, JOB_STATES.CANCELLED);
      return { ...job };
    },

    getJob(jobId) {
      const job = jobs.get(jobId);
      if (!job) {
        throw new GenerationError(`Generation job "${jobId}" not found.`, "JOB_NOT_FOUND", 404);
      }
      return { ...job };
    },

    transitionJob(jobId, nextState, extra = {}) {
      const job = jobs.get(jobId);
      if (!job) {
        throw new GenerationError(`Generation job "${jobId}" not found.`, "JOB_NOT_FOUND", 404);
      }
      return { ...transition(job, nextState, extra) };
    }
  };
}
