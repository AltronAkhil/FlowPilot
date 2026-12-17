// FlowPilot background service worker (Manifest V3).
// Phase 1: extension lifecycle, side-panel launch, storage defaults and messaging.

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