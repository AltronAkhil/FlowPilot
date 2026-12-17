// FlowPilot Phase 2G: Local WebSocket Browser Bridge
// Connects the Phase 2E Local HTTP API (127.0.0.1) to the Chrome Extension
// background service worker with correlation IDs, heartbeats, and timeouts.

import crypto from "node:crypto";
import { WebSocketServer } from "ws";

const ALLOWED_ACTIONS = new Set(["FLOW_STATUS", "FLOW_CAPABILITIES"]);
const REQUEST_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

export const BRIDGE_STATES = Object.freeze({
  DISCONNECTED: "disconnected",
  CONNECTING: "connecting",
  AWAITING_REGISTRATION: "awaiting_registration",
  AUTHENTICATED: "authenticated",
  CONNECTED: "connected",
  REJECTED: "rejected",
  CLOSED: "closed"
});

function sanitizeErrorMessage(msg) {
  const text = String(msg || "Unknown bridge error.");
  return text
    .replace(/[A-Za-z]:\\[^\s]+/g, "[path]")
    .replace(/\/[^\s]+\.(?:mjs|js|ts|json)/g, "[path]")
    .replace(/fp_live_[A-Za-z0-9_-]+/g, "[redacted-key]")
    .split("\n")[0]
    .slice(0, 240);
}

export function createBrowserBridge({
  bridgeToken = process.env.FLOWPILOT_BRIDGE_TOKEN || null,
  requirePairing = true,
  allowedExtensionIds = [],
  allowUnlistedExtensionsForTesting = false,
  requestTimeoutMs = 8000,
  heartbeatTimeoutMs = 30_000,
  capabilityTtlMs = 300_000,
  maxMessageBytes = 1024 * 1024,
  maxConcurrentRequests = 16
} = {}) {
  const allowedOriginSet = new Set(
    allowedExtensionIds.map((id) => `chrome-extension://${id}`.toLowerCase())
  );
  const allowedExtSet = new Set(allowedExtensionIds);
  const pairingCodes = new Map(); // code -> { expiresAt, used }

  const cleanupExpiredPairingCodes = () => {
    const now = Date.now();
    for (const [code, entry] of pairingCodes.entries()) {
      if (entry.expiresAt <= now || entry.used) {
        pairingCodes.delete(code);
      }
    }
  };

  let activeSocket = null;
  let bridgeState = BRIDGE_STATES.DISCONNECTED;
  let extensionId = null;
  let connectedAt = null;
  let lastHeartbeatAt = null;
  let lastInspectionAt = null;
  let heartbeatTimer = null;
  const pendingRequests = new Map();

  const wss = new WebSocketServer({ noServer: true });

  const rejectAllPending = (reason) => {
    for (const [id, entry] of pendingRequests.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pendingRequests.delete(id);
    }
  };

  const clearConnection = (nextState = BRIDGE_STATES.DISCONNECTED) => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    activeSocket = null;
    bridgeState = nextState;
    extensionId = null;
    connectedAt = null;
    rejectAllPending("Extension disconnected from local bridge.");
  };

  wss.on("connection", (ws, req) => {
    if (activeSocket && activeSocket !== ws) {
      activeSocket.close(1000, "Replaced by new extension connection");
      clearConnection(BRIDGE_STATES.DISCONNECTED);
    }

    let authenticated = !bridgeToken && !requirePairing;
    let registered = false;
    activeSocket = ws;
    bridgeState = BRIDGE_STATES.AWAITING_REGISTRATION;
    connectedAt = new Date().toISOString();
    lastHeartbeatAt = Date.now();

    heartbeatTimer = setInterval(() => {
      if (lastHeartbeatAt && Date.now() - lastHeartbeatAt > heartbeatTimeoutMs) {
        ws.close(1001, "Heartbeat timeout");
      }
    }, Math.min(heartbeatTimeoutMs, 10_000));

    ws.on("message", (raw) => {
      if (Buffer.byteLength(raw) > maxMessageBytes) {
        ws.close(1009, "Message too large");
        return;
      }

      let msg;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "register") {
        if (registered) {
          ws.close(1008, "Duplicate registration");
          return;
        }
        if ((bridgeToken || requirePairing) && !authenticated) {
          const pairingEntry = typeof msg.pairingCode === "string" ? pairingCodes.get(msg.pairingCode) : null;
          if (pairingEntry && !pairingEntry.used && pairingEntry.expiresAt > Date.now()) {
            pairingEntry.used = true;
            authenticated = true;
          } else if (bridgeToken && msg.bridgeToken === bridgeToken) {
            authenticated = true;
          } else {
            bridgeState = BRIDGE_STATES.REJECTED;
            ws.close(1008, "Unauthorized bridge credential");
            return;
          }
        }
        if (typeof msg.extensionId !== "string" || !msg.extensionId.trim() || msg.extensionId.length > 64) {
          bridgeState = BRIDGE_STATES.REJECTED;
          ws.close(1008, "Invalid extensionId");
          return;
        }
        if (!allowUnlistedExtensionsForTesting && !allowedExtSet.has(msg.extensionId.trim())) {
          bridgeState = BRIDGE_STATES.REJECTED;
          ws.close(1008, "Unauthorized extensionId");
          return;
        }
        registered = true;
        bridgeState = BRIDGE_STATES.CONNECTED;
        extensionId = msg.extensionId.trim();
        lastHeartbeatAt = Date.now();
        ws.send(JSON.stringify({ type: "registered", connectedAt }));
        return;
      }

      if (!authenticated || !registered) {
        ws.close(1008, "Unauthorized");
        return;
      }

      if (msg.type === "heartbeat") {
        lastHeartbeatAt = Date.now();
        ws.send(JSON.stringify({ type: "heartbeat_ack", timestamp: Date.now() }));
        return;
      }

      if (msg.type === "response" && typeof msg.requestId === "string" && REQUEST_ID_REGEX.test(msg.requestId)) {
        if (typeof msg.ok !== "boolean") return;
        const entry = pendingRequests.get(msg.requestId);
        if (!entry) return;
        clearTimeout(entry.timer);
        pendingRequests.delete(msg.requestId);
        if (msg.ok) {
          lastInspectionAt = new Date().toISOString();
          entry.resolve(msg.data);
        } else {
          entry.reject(new Error(sanitizeErrorMessage(msg.error || "Extension request failed.")));
        }
      }
    });

    ws.on("close", () => {
      if (activeSocket === ws) clearConnection();
    });

    ws.on("error", () => {
      if (activeSocket === ws) clearConnection();
    });
  });

  const sendRequest = (action) => {
    if (!ALLOWED_ACTIONS.has(action)) {
      return Promise.reject(new Error(`Unsupported bridge action "${action}".`));
    }
    if (!activeSocket || activeSocket.readyState !== 1 || bridgeState !== BRIDGE_STATES.CONNECTED) {
      return Promise.reject(new Error("Chrome extension is not connected to the local bridge."));
    }
    if (pendingRequests.size >= maxConcurrentRequests) {
      return Promise.reject(new Error("Too many concurrent bridge requests."));
    }

    const requestId = crypto.randomUUID();
    if (pendingRequests.has(requestId)) {
      return Promise.reject(new Error("Duplicate requestId."));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        reject(new Error(`Extension request "${action}" timed out after ${requestTimeoutMs}ms.`));
      }, requestTimeoutMs);

      pendingRequests.set(requestId, { resolve, reject, timer });
      activeSocket.send(JSON.stringify({ type: "request", requestId, action }));
    });
  };

  return {
    attach(httpServer, { path = "/bridge" } = {}) {
      httpServer.on("upgrade", (req, socket, head) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        if (url.pathname !== path) {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }

        const origin = String(req.headers.origin || "").toLowerCase();
        if (allowedOriginSet.size > 0 && !allowedOriginSet.has(origin)) {
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }

        if (bridgeToken) {
          const auth = req.headers["x-flowpilot-bridge-token"];
          if (auth !== bridgeToken) {
            socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
            socket.destroy();
            return;
          }
        }

        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit("connection", ws, req);
        });
      });
    },

    createPairingCode(ttlMs = 120_000) {
      cleanupExpiredPairingCodes();
      const code = crypto.randomBytes(24).toString("base64url");
      const expiresAt = Date.now() + ttlMs;
      pairingCodes.set(code, { expiresAt, used: false });
      return { code, expiresAt: new Date(expiresAt).toISOString() };
    },

    isConnected: () => Boolean(activeSocket && activeSocket.readyState === 1 && bridgeState === BRIDGE_STATES.CONNECTED),
    getExtensionId: () => extensionId,
    getBridgeState: () => ({
      state: bridgeState,
      browserIntegrationAvailable: Boolean(activeSocket && activeSocket.readyState === 1 && bridgeState === BRIDGE_STATES.CONNECTED),
      extensionId,
      connectedAt,
      lastHeartbeatAt: lastHeartbeatAt ? new Date(lastHeartbeatAt).toISOString() : null,
      lastInspectionAt
    }),

    async getStatus() {
      if (!activeSocket || activeSocket.readyState !== 1) {
        return {
          browserIntegrationAvailable: false,
          flowConnected: false,
          inspectionStatus: "unavailable",
          lastInspectionAt,
          error: "Chrome extension is not connected to the local bridge."
        };
      }
      try {
        return await sendRequest("FLOW_STATUS");
      } catch (err) {
        return {
          browserIntegrationAvailable: true,
          flowConnected: false,
          inspectionStatus: "error",
          lastInspectionAt,
          error: err?.message || "Failed to query Flow status from extension."
        };
      }
    },

    async getCapabilities() {
      if (!activeSocket || activeSocket.readyState !== 1) {
        return {
          available: false,
          stale: false,
          inspectedAt: lastInspectionAt,
          capabilities: null,
          error: "Chrome extension is not connected to the local bridge."
        };
      }
      try {
        const res = await sendRequest("FLOW_CAPABILITIES");
        const inspectedAt = res?.inspectedAt || null;
        const ageMs = inspectedAt ? Date.now() - Date.parse(inspectedAt) : Infinity;
        const stale = !res?.available || !inspectedAt || ageMs > capabilityTtlMs;
        const freshness = !res?.available
          ? "unavailable"
          : !inspectedAt
            ? "unknown"
            : stale
              ? "stale"
              : "fresh";
        return { ...res, stale, freshness };
      } catch (err) {
        return {
          available: false,
          stale: Boolean(lastInspectionAt),
          inspectedAt: lastInspectionAt,
          capabilities: null,
          error: err?.message || "Failed to inspect Flow capabilities from extension."
        };
      }
    },

    close() {
      clearConnection();
      return new Promise((resolve) => wss.close(() => resolve()));
    }
  };
}
