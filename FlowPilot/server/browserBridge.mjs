// FlowPilot Phase 2G: Local WebSocket Browser Bridge
// Connects the Phase 2E Local HTTP API (127.0.0.1) to the Chrome Extension
// background service worker with correlation IDs, heartbeats, and timeouts.

import crypto from "node:crypto";
import { WebSocketServer } from "ws";

export function createBrowserBridge({
  bridgeToken = process.env.FLOWPILOT_BRIDGE_TOKEN || null,
  allowedExtensionIds = [],
  requestTimeoutMs = 8000,
  heartbeatTimeoutMs = 30_000
} = {}) {
  const allowedOriginSet = new Set(
    allowedExtensionIds.map((id) => `chrome-extension://${id}`.toLowerCase())
  );

  let activeSocket = null;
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

  const clearConnection = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    activeSocket = null;
    extensionId = null;
    connectedAt = null;
    rejectAllPending("Extension disconnected from local bridge.");
  };

  wss.on("connection", (ws) => {
    if (activeSocket && activeSocket !== ws) {
      activeSocket.close(1000, "Replaced by new extension connection");
      clearConnection();
    }

    activeSocket = ws;
    connectedAt = new Date().toISOString();
    lastHeartbeatAt = Date.now();

    heartbeatTimer = setInterval(() => {
      if (lastHeartbeatAt && Date.now() - lastHeartbeatAt > heartbeatTimeoutMs) {
        ws.close(1001, "Heartbeat timeout");
      }
    }, Math.min(heartbeatTimeoutMs, 10_000));

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "register") {
        extensionId = typeof msg.extensionId === "string" ? msg.extensionId : "unknown";
        lastHeartbeatAt = Date.now();
        ws.send(JSON.stringify({ type: "registered", connectedAt }));
        return;
      }

      if (msg.type === "heartbeat") {
        lastHeartbeatAt = Date.now();
        ws.send(JSON.stringify({ type: "heartbeat_ack", timestamp: Date.now() }));
        return;
      }

      if (msg.type === "response" && typeof msg.requestId === "string") {
        const entry = pendingRequests.get(msg.requestId);
        if (!entry) return;
        clearTimeout(entry.timer);
        pendingRequests.delete(msg.requestId);
        if (msg.ok) {
          lastInspectionAt = new Date().toISOString();
          entry.resolve(msg.data);
        } else {
          entry.reject(new Error(msg.error || "Extension request failed."));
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
    if (!activeSocket || activeSocket.readyState !== 1) {
      return Promise.reject(new Error("Chrome extension is not connected to the local bridge."));
    }

    const requestId = crypto.randomUUID();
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

    isConnected: () => Boolean(activeSocket && activeSocket.readyState === 1),
    getExtensionId: () => extensionId,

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
        return await sendRequest("FLOW_CAPABILITIES");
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
