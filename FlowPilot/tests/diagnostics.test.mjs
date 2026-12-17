import test from "node:test";
import assert from "node:assert/strict";
import { sendMessageToFlowTab } from "../messaging.js";

test("existing content script responds normally without injection", async () => {
  let injectCount = 0;
  const chromeMock = {
    tabs: {
      sendMessage: async () => ({ isFlow: true, pageType: "project" })
    },
    scripting: {
      executeScript: async () => { injectCount += 1; }
    }
  };

  const res = await sendMessageToFlowTab(1, { type: "FLOWPILOT_INSPECT" }, chromeMock);
  assert.equal(res.isFlow, true);
  assert.equal(injectCount, 0);
});

test("missing listener triggers one injection and retries once", async () => {
  let sendCount = 0;
  let injectCount = 0;
  const chromeMock = {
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
  };

  const res = await sendMessageToFlowTab(1, { type: "FLOWPILOT_INSPECT_SETTINGS" }, chromeMock);
  assert.equal(res.isFlow, true);
  assert.equal(injectCount, 1);
  assert.equal(sendCount, 2);
});

test("restricted tab injection failure gives actionable error", async () => {
  const chromeMock = {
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
  };

  await assert.rejects(
    () => sendMessageToFlowTab(1, { type: "FLOWPILOT_INSPECT" }, chromeMock),
    /restricted browser page/i
  );
});

test("second failure after injection is reported without endless retry", async () => {
  let sendCount = 0;
  let injectCount = 0;
  const chromeMock = {
    tabs: {
      sendMessage: async () => {
        sendCount += 1;
        throw new Error("Could not establish connection. Receiving end does not exist.");
      }
    },
    scripting: {
      executeScript: async () => { injectCount += 1; }
    }
  };

  await assert.rejects(
    () => sendMessageToFlowTab(1, { type: "FLOWPILOT_INSPECT_MODEL_DROPDOWN" }, chromeMock),
    /does not have an accessible content script/i
  );
  assert.equal(injectCount, 1);
  assert.equal(sendCount, 2);
});
