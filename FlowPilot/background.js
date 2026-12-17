// FlowPilot background service worker (Manifest V3).
// Phase 1: extension lifecycle, side-panel launch, storage defaults and messaging.
// Phase 2G: local WebSocket bridge client for FlowPilot Local HTTP API.

import { sendMessageToFlowTab } from "./messaging.js";

const BRIDGE_URL = "ws://127.0.0.1:3847/bridge";

const DEFAULT_SETTINGS = {
  automationMode: "full",
  generationIntervalSeconds: 8,
  autoDownload: false,
  downloadFolder: "FlowPilot",
  requireReviewBeforeGenerate: true,
  theme: "dark"
};

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(["settings", "projects", "activeProjectId"]);
  if (!existing.settings) await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  if (!Array.isArray(existing.projects)) await chrome.storage.local.set({ projects: [] });
  if (existing.activeProjectId === undefined) await chrome.storage.local.set({ activeProjectId: null });
});

chrome.action.onClicked.addListener(async (tab) => {
  if (tab?.id) {
    await chrome.sidePanel.open({ tabId: tab.id });
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "FLOWPILOT_PING") {
    sendResponse({ ok: true, version: chrome.runtime.getManifest().version });
    return;
  }
  if (message?.type === "FLOW_PAGE_STATUS") {
    chrome.storage.session.set({
      flowPageStatus: {
        detected: Boolean(message.detected),
        url: sender.tab?.url ?? "",
        title: message.title ?? "",
        checkedAt: Date.now()
      }
    }).then(() => sendResponse({ ok: true }));
    return true;
  }
});

function isFlowTabUrl(url = "") {
  return (
    url === "https://flow.google.com/" ||
    url.startsWith("https://flow.google.com/project/") ||
    url.startsWith("https://labs.google/fx/tools/flow")
  );
}

async function findActiveFlowTab() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const active = tabs.find((t) => isFlowTabUrl(t.url || ""));
  if (active) return active;
  const allTabs = await chrome.tabs.query({});
  return allTabs.find((t) => isFlowTabUrl(t.url || "")) || null;
}

async function handleBridgeRequest(action) {
  const tab = await findActiveFlowTab();
  if (!tab?.id) {
    if (action === "FLOW_STATUS") {
      return {
        browserIntegrationAvailable: true,
        flowConnected: false,
        inspectionStatus: "unavailable",
        lastInspectionAt: null,
        error: "No Google Flow tab is currently open in Chrome."
      };
    }
    return {
      available: false,
      stale: false,
      inspectedAt: null,
      capabilities: null,
      error: "No Google Flow tab is currently open in Chrome."
    };
  }

  if (action === "FLOW_STATUS") {
    const ping = await sendMessageToFlowTab(tab.id, { type: "FLOWPILOT_PING_PAGE" });
    return {
      browserIntegrationAvailable: true,
      flowConnected: Boolean(ping?.isFlow),
      pageType: ping?.pageType || "unknown",
      inspectionStatus: ping?.isFlow ? "ok" : "unavailable",
      lastInspectionAt: new Date().toISOString()
    };
  }

  if (action === "FLOW_CAPABILITIES") {
    const caps = await sendMessageToFlowTab(tab.id, {
      type: "FLOWPILOT_INSPECT_SETTINGS",
      autoOpen: true
    });
    return {
      available: Boolean(caps?.isFlow),
      stale: false,
      inspectedAt: caps?.inspectedAt || new Date().toISOString(),
      capabilities: caps
    };
  }

  throw new Error(`Unsupported bridge action: ${action}`);
}

let bridgeSocket = null;
let bridgeHeartbeatTimer = null;
let bridgeReconnectTimer = null;
let reconnectAttempt = 0;

const ALLOWED_BRIDGE_ACTIONS = new Set(["FLOW_STATUS", "FLOW_CAPABILITIES"]);
const REQUEST_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

async function connectBridge() {
  if (bridgeSocket && (bridgeSocket.readyState === WebSocket.OPEN || bridgeSocket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    const stored = await chrome.storage.local.get(["bridgeToken", "pairingCode"]).catch(() => ({}));
    const bridgeToken = typeof stored?.bridgeToken === "string" ? stored.bridgeToken : undefined;
    const pairingCode = typeof stored?.pairingCode === "string" ? stored.pairingCode : undefined;

    const ws = new WebSocket(BRIDGE_URL);
    bridgeSocket = ws;

    ws.addEventListener("open", () => {
      const regPayload = {
        type: "register",
        extensionId: chrome.runtime.id,
        version: chrome.runtime.getManifest().version
      };
      if (bridgeToken) regPayload.bridgeToken = bridgeToken;
      if (pairingCode) regPayload.pairingCode = pairingCode;
      ws.send(JSON.stringify(regPayload));
    });

    ws.addEventListener("message", async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg?.type === "registered") {
        reconnectAttempt = 0;
        if (bridgeHeartbeatTimer) clearInterval(bridgeHeartbeatTimer);
        bridgeHeartbeatTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "heartbeat", timestamp: Date.now() }));
          }
        }, 15_000);
        return;
      }
      if (
        msg?.type === "request" &&
        typeof msg.requestId === "string" &&
        REQUEST_ID_REGEX.test(msg.requestId)
      ) {
        if (!ALLOWED_BRIDGE_ACTIONS.has(msg.action)) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: false,
              error: `Unsupported bridge action: ${String(msg.action)}`
            }));
          }
          return;
        }
        try {
          const data = await handleBridgeRequest(msg.action);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "response", requestId: msg.requestId, ok: true, data }));
          }
        } catch (err) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: false,
              error: err?.message || "Bridge request failed."
            }));
          }
        }
      }
    });

    const scheduleReconnect = () => {
      if (bridgeHeartbeatTimer) {
        clearInterval(bridgeHeartbeatTimer);
        bridgeHeartbeatTimer = null;
      }
      if (bridgeSocket === ws) bridgeSocket = null;
      if (!bridgeReconnectTimer) {
        const baseDelay = Math.min(30_000, 2000 * (2 ** reconnectAttempt));
        const jitter = Math.floor(Math.random() * 1000);
        reconnectAttempt = Math.min(reconnectAttempt + 1, 5);
        bridgeReconnectTimer = setTimeout(() => {
          bridgeReconnectTimer = null;
          connectBridge();
        }, baseDelay + jitter);
      }
    };

    ws.addEventListener("close", scheduleReconnect);
    ws.addEventListener("error", scheduleReconnect);
  } catch {
    // Retry on next wake/timer
  }
}

chrome.runtime.onStartup.addListener(() => {
  connectBridge();
});

connectBridge();