import test from "node:test";
import assert from "node:assert/strict";

// Mocked tests for the sidepanel sendMessageToFlowTab injection & retry contract.
function createDiagnosticsHelper(chromeMock) {
  function isMissingReceiverError(error) {
    const msg = error?.message || String(error || "");
    return (
      msg.includes("Receiving end does not exist") ||
      msg.includes("Could not establish connection")
    );
  }

  return async function sendMessageToFlowTab(tabId, message) {
    try {
      return await chromeMock.tabs.sendMessage(tabId, message);
    } catch (error) {
      if (!isMissingReceiverError(error)) {
        throw error;
      }

      if (!chromeMock.scripting?.executeScript) {
        throw new Error(
          "Extension scripting permission is unavailable. Reload FlowPilot and refresh the Google Flow tab."
        );
      }

      try {
        await chromeMock.scripting.executeScript({
          target: { tabId },
          files: ["content.js"]
        });
      } catch (injectError) {
        const injectMsg = injectError?.message || String(injectError || "");
        if (/cannot access|restricted|chrome:\/\//i.test(injectMsg)) {
          throw new Error("The active tab is a restricted browser page. Switch to a Google Flow tab and retry.");
        }
        throw new Error(
          `Content script injection failed (${injectMsg || "unknown error"}). Refresh the Google Flow tab and retry.`
        );
      }

      try {
        return await chromeMock.tabs.sendMessage(tabId, message);
      } catch (retryError) {
        if (isMissingReceiverError(retryError)) {
          throw new Error(
            "Google Flow tab does not have an accessible content script. Refresh the Google Flow tab and retry."
          );
        }
        throw retryError;
      }
    }
  };
}

test("existing content script responds normally without injection", async () => {
  let injectCount = 0;
  const sendMessageToFlowTab = createDiagnosticsHelper({
    tabs: {
      sendMessage: async () => ({ isFlow: true, pageType: "project" })
    },
    scripting: {
      executeScript: async () => { injectCount += 1; }
    }
  });

  const res = await sendMessageToFlowTab(1, { type: "FLOWPILOT_INSPECT" });
  assert.equal(res.isFlow, true);
  assert.equal(injectCount, 0);
});

test("missing listener triggers one injection and retries once", async () => {
  let sendCount = 0;
  let injectCount = 0;
  const sendMessageToFlowTab = createDiagnosticsHelper({
    tabs: {
      sendMessage: async () => {
        sendCount += 1;
        if (sendCount === 1) {
          throw new Error("Could not establish connection. Receiving end does not exist.");
        }
        return { isFlow: true, pageType: "project" };
      }
    },
    scripting: {
      executeScript: async () => { injectCount += 1; }
    }
  });

  const res = await sendMessageToFlowTab(1, { type: "FLOWPILOT_INSPECT_SETTINGS" });
  assert.equal(res.isFlow, true);
  assert.equal(injectCount, 1);
  assert.equal(sendCount, 2);
});

test("restricted tab injection failure gives actionable error", async () => {
  const sendMessageToFlowTab = createDiagnosticsHelper({
    tabs: {
      sendMessage: async () => {
        throw new Error("Could not establish connection. Receiving end does not exist.");
      }
    },
    scripting: {
      executeScript: async () => {
        throw new Error("Cannot access a chrome:// URL");
      }
    }
  });

  await assert.rejects(
    () => sendMessageToFlowTab(1, { type: "FLOWPILOT_INSPECT" }),
    /restricted browser page/i
  );
});

test("second failure after injection is reported without endless retry", async () => {
  let sendCount = 0;
  let injectCount = 0;
  const sendMessageToFlowTab = createDiagnosticsHelper({
    tabs: {
      sendMessage: async () => {
        sendCount += 1;
        throw new Error("Could not establish connection. Receiving end does not exist.");
      }
    },
    scripting: {
      executeScript: async () => { injectCount += 1; }
    }
  });

  await assert.rejects(
    () => sendMessageToFlowTab(1, { type: "FLOWPILOT_INSPECT_MODEL_DROPDOWN" }),
    /does not have an accessible content script/i
  );
  assert.equal(injectCount, 1);
  assert.equal(sendCount, 2);
});
