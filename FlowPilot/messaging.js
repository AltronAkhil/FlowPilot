// FlowPilot: Shared extension messaging helper with single-shot content.js injection.

export function isMissingReceiverError(error) {
  const msg = error?.message || String(error || "");
  return (
    msg.includes("Receiving end does not exist") ||
    msg.includes("Could not establish connection")
  );
}

export async function sendMessageToFlowTab(tabId, message, chromeApi = globalThis.chrome) {
  try {
    return await chromeApi.tabs.sendMessage(tabId, message);
  } catch (error) {
    if (!isMissingReceiverError(error)) {
      throw error;
    }

    if (!chromeApi.scripting?.executeScript) {
      throw new Error(
        "Extension scripting permission is unavailable. Reload FlowPilot and refresh the Google Flow tab."
      );
    }

    try {
      await chromeApi.scripting.executeScript({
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
      return await chromeApi.tabs.sendMessage(tabId, message);
    } catch (retryError) {
      if (isMissingReceiverError(retryError)) {
        throw new Error(
          "Google Flow tab does not have an accessible content script. Refresh the Google Flow tab and retry."
        );
      }
      throw retryError;
    }
  }
}
