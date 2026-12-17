// FlowPilot Phase 2E: Local Authenticated HTTP API
// Binds exclusively to 127.0.0.1, reuses Phase 2D keyStore for authentication
// and scope enforcement, and exposes read-only /health, /flow/status, and /flow/capabilities.

import http from "node:http";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { createKeyStore } from "../keyStore.mjs";
import { createBrowserBridge } from "./browserBridge.mjs";
import { createGenerationEngine, GenerationError } from "./generationEngine.mjs";

export const API_VERSION = "v1";
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 3847;

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  });
  res.end(body);
}

function sendError(res, statusCode, code, message, requestId) {
  sendJson(res, statusCode, {
    error: {
      code,
      message,
      requestId
    }
  });
}

function isAllowedHost(hostHeader, boundPort) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return false;
  const normalized = hostHeader.trim().toLowerCase();
  const allowed = new Set([
    "127.0.0.1",
    `127.0.0.1:${boundPort}`,
    "localhost",
    `localhost:${boundPort}`
  ]);
  return allowed.has(normalized);
}

async function readJsonBody(req, maxBodyBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBodyBytes) {
      throw new GenerationError("Request body exceeds size limit.", "PAYLOAD_TOO_LARGE", 413);
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new GenerationError("Request body must be valid JSON.", "INVALID_JSON", 400);
  }
}

export function createFlowPilotHttpApi({
  keyStore = createKeyStore(),
  flowProvider = null,
  generationEngine = null,
  port = Number(process.env.FLOWPILOT_API_PORT || DEFAULT_PORT),
  allowedOrigins = [],
  rateLimitMax = 120,
  rateLimitWindowMs = 60_000,
  maxBodyBytes = 64 * 1024
} = {}) {
  const engine = generationEngine || createGenerationEngine({ flowProvider });
  const startedAt = Date.now();
  const allowedOriginSet = new Set(allowedOrigins.map((o) => String(o).toLowerCase()));
  const rateBuckets = new Map();
  let boundPort = port;

  const checkRateLimit = (key) => {
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.windowStart >= rateLimitWindowMs) {
      rateBuckets.set(key, { windowStart: now, count: 1 });
      return true;
    }
    if (bucket.count >= rateLimitMax) {
      return false;
    }
    bucket.count += 1;
    return true;
  };

  const server = http.createServer(async (req, res) => {
    const requestId = crypto.randomUUID();
    try {
      // 1. Host header validation (DNS rebinding protection)
      if (!isAllowedHost(req.headers.host, boundPort)) {
        return sendError(res, 403, "FORBIDDEN_HOST", "Host header is not permitted.", requestId);
      }

      // 2. Origin / CORS protection (never wildcard)
      const origin = req.headers.origin;
      if (origin !== undefined) {
        if (!allowedOriginSet.has(String(origin).toLowerCase())) {
          return sendError(res, 403, "FORBIDDEN_ORIGIN", "Origin is not permitted.", requestId);
        }
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }

      // 3. Rate limiting
      const clientIp = req.socket?.remoteAddress || "127.0.0.1";
      if (!checkRateLimit(clientIp)) {
        return sendError(res, 429, "RATE_LIMITED", "Too many requests. Please retry later.", requestId);
      }

      // 4. Parse URL & reject query-string credentials
      const url = new URL(req.url || "/", `http://${DEFAULT_HOST}:${boundPort}`);
      if (url.searchParams.has("key") || url.searchParams.has("api_key") || url.searchParams.has("token")) {
        return sendError(
          res,
          400,
          "INVALID_REQUEST",
          "Connect Keys must be sent in the Authorization: Bearer header, not query parameters.",
          requestId
        );
      }

      // 5. Enforce request size limit if body is present
      const contentLength = Number(req.headers["content-length"] || 0);
      if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
        return sendError(res, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds size limit.", requestId);
      }

      // 6. Route handling
      if (url.pathname === "/health") {
        if (req.method !== "GET") {
          return sendError(res, 405, "METHOD_NOT_ALLOWED", "Only GET is supported on /health.", requestId);
        }
        return sendJson(res, 200, {
          status: "ok",
          apiVersion: API_VERSION,
          service: "flowpilot-local-api",
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000)
        });
      }

      if (url.pathname === "/flow/status" || url.pathname === "/flow/capabilities") {
        if (req.method !== "GET") {
          return sendError(res, 405, "METHOD_NOT_ALLOWED", `Only GET is supported on ${url.pathname}.`, requestId);
        }

        const authHeader = req.headers.authorization;
        if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
          return sendError(res, 401, "UNAUTHORIZED", "Missing or invalid Authorization: Bearer header.", requestId);
        }
        const token = authHeader.slice("Bearer ".length).trim();
        if (!token) {
          return sendError(res, 401, "UNAUTHORIZED", "Missing Connect Key.", requestId);
        }

        const auth = await keyStore.verifyAndTouch(token, "inspect");
        if (!auth.valid) {
          if (auth.reason === "insufficient_scope") {
            return sendError(res, 403, "FORBIDDEN", 'Connect Key lacks required "inspect" scope.', requestId);
          }
          return sendError(res, 401, "UNAUTHORIZED", "Invalid, expired, or revoked Connect Key.", requestId);
        }

        if (url.pathname === "/flow/status") {
          if (!flowProvider?.getStatus) {
            return sendJson(res, 200, {
              browserIntegrationAvailable: false,
              flowConnected: false,
              inspectionStatus: "unavailable",
              lastInspectionAt: null,
              error: "Browser extension bridge is not connected."
            });
          }
          const status = await flowProvider.getStatus();
          return sendJson(res, 200, status);
        }

        if (url.pathname === "/flow/capabilities") {
          if (!flowProvider?.getCapabilities) {
            return sendJson(res, 200, {
              available: false,
              stale: false,
              inspectedAt: null,
              capabilities: null,
              error: "No Google Flow inspection data available. Browser extension bridge is not connected."
            });
          }
          const caps = await flowProvider.getCapabilities();
          return sendJson(res, 200, caps);
        }
      }

      if (url.pathname === "/flow/generate" || url.pathname.startsWith("/flow/generate/")) {
        const authHeader = req.headers.authorization;
        if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
          return sendError(res, 401, "UNAUTHORIZED", "Missing or invalid Authorization: Bearer header.", requestId);
        }
        const token = authHeader.slice("Bearer ".length).trim();
        if (!token) {
          return sendError(res, 401, "UNAUTHORIZED", "Missing Connect Key.", requestId);
        }

        const isStatusGet = req.method === "GET" && /^\/flow\/generate\/[^/]+$/.test(url.pathname);
        const requiredScope = isStatusGet ? "inspect" : "generate";
        const auth = await keyStore.verifyAndTouch(token, requiredScope);
        if (!auth.valid) {
          if (auth.reason === "insufficient_scope") {
            return sendError(res, 403, "FORBIDDEN", `Connect Key lacks required "${requiredScope}" scope.`, requestId);
          }
          return sendError(res, 401, "UNAUTHORIZED", "Invalid, expired, or revoked Connect Key.", requestId);
        }

        try {
          if (url.pathname === "/flow/generate") {
            if (req.method !== "POST") {
              return sendError(res, 405, "METHOD_NOT_ALLOWED", "Only POST is supported on /flow/generate.", requestId);
            }
            const body = await readJsonBody(req, maxBodyBytes);
            const idempotencyKey = req.headers["x-idempotency-key"] || body.idempotencyKey || null;
            const job = await engine.createJob(body, {
              ownerKeyId: auth.record.id,
              client: auth.record.client,
              clientName: auth.record.name,
              idempotencyKey
            });
            return sendJson(res, 201, { job });
          }

          const confirmMatch = url.pathname.match(/^\/flow\/generate\/([^/]+)\/confirm$/);
          if (confirmMatch) {
            if (req.method !== "POST") {
              return sendError(res, 405, "METHOD_NOT_ALLOWED", "Only POST is supported on /confirm.", requestId);
            }
            const job = await engine.confirmJob(confirmMatch[1], auth.record.id);
            return sendJson(res, 200, { job });
          }

          const cancelMatch = url.pathname.match(/^\/flow\/generate\/([^/]+)\/cancel$/);
          if (cancelMatch) {
            if (req.method !== "POST") {
              return sendError(res, 405, "METHOD_NOT_ALLOWED", "Only POST is supported on /cancel.", requestId);
            }
            const job = await engine.cancelJob(cancelMatch[1], auth.record.id);
            return sendJson(res, 200, { job });
          }

          const statusMatch = url.pathname.match(/^\/flow\/generate\/([^/]+)$/);
          if (statusMatch) {
            if (req.method !== "GET") {
              return sendError(res, 405, "METHOD_NOT_ALLOWED", "Only GET is supported on /flow/generate/:jobId.", requestId);
            }
            const job = engine.getJob(statusMatch[1], auth.record.id);
            return sendJson(res, 200, { job });
          }
        } catch (err) {
          if (err instanceof GenerationError) {
            return sendError(res, err.statusCode, err.code, err.message, requestId);
          }
          throw err;
        }
      }

      return sendError(res, 404, "NOT_FOUND", "Endpoint not found.", requestId);
    } catch {
      return sendError(res, 500, "INTERNAL_ERROR", "An internal server error occurred.", requestId);
    }
  });

  return {
    server,
    get port() {
      return boundPort;
    },
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, DEFAULT_HOST, () => {
          server.removeListener("error", reject);
          const addr = server.address();
          boundPort = typeof addr === "object" && addr ? addr.port : port;
          resolve({ host: DEFAULT_HOST, port: boundPort });
        });
      });
    },
    stop() {
      return new Promise((resolve, reject) => {
        if (!server.listening) return resolve();
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bridge = createBrowserBridge();
  const api = createFlowPilotHttpApi({ flowProvider: bridge });
  bridge.attach(api.server, { path: "/bridge" });
  api.start().then(({ host, port }) => {
    console.log(`FlowPilot Local API listening on http://${host}:${port} (bridge: ws://${host}:${port}/bridge)`);
  });

  const shutdown = () => {
    bridge.close().finally(() => {
      api.stop().then(() => process.exit(0)).catch(() => process.exit(1));
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
