import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createKeyStore } from "../keyStore.mjs";
import { createFlowPilotHttpApi } from "../server/httpApi.mjs";
import { createGenerationEngine, JOB_STATES, GenerationError } from "../server/generationEngine.mjs";

test("generationEngine validates requests, enforces confirmation, and prevents duplicates", async () => {
  const flowProvider = {
    getCapabilities: async () => ({
      available: true,
      capabilities: {
        availableModes: ["Image", "Video"],
        availableModels: ["Nano Banana 3"],
        aspectRatios: ["16:9"]
      }
    })
  };

  const engine = createGenerationEngine({ flowProvider });

  await assert.rejects(
    () => engine.createJob({ type: "audio", prompt: "test" }),
    (err) => err instanceof GenerationError && err.code === "INVALID_GENERATION_REQUEST"
  );

  await assert.rejects(
    () => engine.createJob({ type: "image", prompt: "   " }),
    (err) => err instanceof GenerationError && err.code === "INVALID_GENERATION_REQUEST"
  );

  await assert.rejects(
    () => engine.createJob({ type: "image", prompt: "a cat", aspectRatio: "21:9" }),
    (err) => err instanceof GenerationError && err.code === "INVALID_GENERATION_REQUEST"
  );

  const job = await engine.createJob(
    { type: "image", prompt: "a cinematic sunset", aspectRatio: "16:9" },
    { client: "antigravity", idempotencyKey: "req-1" }
  );
  assert.equal(job.state, JOB_STATES.AWAITING_CONFIRMATION);

  await assert.rejects(
    () => engine.createJob({ type: "image", prompt: "a cinematic sunset" }, { idempotencyKey: "req-1" }),
    (err) => err instanceof GenerationError && err.code === "DUPLICATE_SUBMISSION"
  );

  const confirmed = engine.confirmJob(job.id);
  assert.equal(confirmed.state, JOB_STATES.READY);
  assert.ok(confirmed.confirmedAt);

  const cancelled = engine.cancelJob(job.id);
  assert.equal(cancelled.state, JOB_STATES.CANCELLED);

  assert.throws(
    () => engine.confirmJob(job.id),
    (err) => err instanceof GenerationError && err.code === "INVALID_STATE_TRANSITION"
  );
});

test("HTTP API enforces generate scope and supports create, status, confirm, and cancel", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flowpilot-gen-api-"));
  const storePath = path.join(tmpDir, "connect-keys.json");
  const keyStore = createKeyStore(storePath);
  const api = createFlowPilotHttpApi({ keyStore, port: 0 });
  const { host, port } = await api.start();
  const baseUrl = `http://${host}:${port}`;

  try {
    const inspectKey = await keyStore.createKey({ client: "claude", scopes: ["inspect"] });
    const genKey = await keyStore.createKey({ client: "antigravity", scopes: ["inspect", "generate"] });

    // inspect-only key must get 403 on POST /flow/generate
    const forbidden = await fetch(`${baseUrl}/flow/generate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${inspectKey.plaintextKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ type: "image", prompt: "a mountain" })
    });
    assert.equal(forbidden.status, 403);

    // generate key creates job in awaiting_confirmation
    const created = await fetch(`${baseUrl}/flow/generate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${genKey.plaintextKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ type: "image", prompt: "a mountain" })
    });
    assert.equal(created.status, 201);
    const { job } = await created.json();
    assert.equal(job.state, JOB_STATES.AWAITING_CONFIRMATION);

    // inspect key can read job status
    const statusRes = await fetch(`${baseUrl}/flow/generate/${job.id}`, {
      headers: { Authorization: `Bearer ${inspectKey.plaintextKey}` }
    });
    assert.equal(statusRes.status, 200);
    assert.equal((await statusRes.json()).job.id, job.id);

    // generate key can confirm job
    const confirmRes = await fetch(`${baseUrl}/flow/generate/${job.id}/confirm`, {
      method: "POST",
      headers: { Authorization: `Bearer ${genKey.plaintextKey}` }
    });
    assert.equal(confirmRes.status, 200);
    assert.equal((await confirmRes.json()).job.state, JOB_STATES.READY);
  } finally {
    await api.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
