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

function connectBridge() {
  if (bridgeSocket && (bridgeSocket.readyState === WebSocket.OPEN || bridgeSocket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    const ws = new WebSocket(BRIDGE_URL);
    bridgeSocket = ws;

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({
        type: "register",
        extensionId: chrome.runtime.id,
        version: chrome.runtime.getManifest().version
      }));

      if (bridgeHeartbeatTimer) clearInterval(bridgeHeartbeatTimer);
      bridgeHeartbeatTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "heartbeat", timestamp: Date.now() }));
        }
      }, 15_000);
    });

    ws.addEventListener("message", async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg?.type === "request" && typeof msg.requestId === "string") {
        try {
          const data = await handleBridgeRequest(msg.action);
          ws.send(JSON.stringify({ type: "response", requestId: msg.requestId, ok: true, data }));
        } catch (err) {
          ws.send(JSON.stringify({
            type: "response",
            requestId: msg.requestId,
            ok: false,
            error: err?.message || "Bridge request failed."
          }));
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
        bridgeReconnectTimer = setTimeout(() => {
          bridgeReconnectTimer = null;
          connectBridge();
        }, 5000);
      }
    };

    ws.addEventListener("close", scheduleReconnect);
    ws.addEventListener("error", scheduleReconnect);
  } catch {
    // Retry on next wake/timer
  }
}

connectBridge();