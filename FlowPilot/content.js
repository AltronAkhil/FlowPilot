// FlowPilot Phase 2A: Flow UI adapter.
// Detects likely prompt controls and generation buttons. It does not submit
// generations during diagnostics. Actual automation is enabled only after the
// live Flow DOM has been inspected and selectors verified.

(() => {
  if (window.__flowPilotInstalled) return;
  window.__flowPilotInstalled = true;

  const isFlow =
    (location.hostname === "labs.google" &&
      location.pathname.startsWith("/fx/tools/flow")) ||
    (location.hostname === "flow.google.com" &&
      (location.pathname === "/" || location.pathname.startsWith("/project/")));

  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" &&
      Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
  };

  const labelOf = (el) => [
    el.getAttribute("aria-label"),
    el.getAttribute("placeholder"),
    el.getAttribute("data-placeholder"),
    el.getAttribute("title"),
    el.innerText,
    el.value
  ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim().slice(0, 180);

  const inspectPage = () => {
    const inputCandidates = [...document.querySelectorAll(
      'textarea, input:not([type="hidden"]):not([type="password"]), [contenteditable="true"], [role="textbox"]'
    )].filter(visible).map((el, index) => ({
      index,
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute("type") || "",
      role: el.getAttribute("role") || "",
      contenteditable: el.getAttribute("contenteditable") || "",
      label: labelOf(el),
      placeholder: el.getAttribute("placeholder") || "",
      ariaLabel: el.getAttribute("aria-label") || "",
      classHint: String(el.className || "").toString().slice(0, 120)
    }));

    const buttonCandidates = [...document.querySelectorAll(
      'button, [role="button"], input[type="button"], input[type="submit"]'
    )].filter(visible).map((el, index) => ({
      index,
      label: labelOf(el),
      disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
      ariaLabel: el.getAttribute("aria-label") || "",
      title: el.getAttribute("title") || ""
    })).filter(x => x.label || x.ariaLabel || x.title);

    return {
      isFlow,
      url: location.href,
      title: document.title,
      inspectedAt: new Date().toISOString(),
      inputs: inputCandidates,
      buttons: buttonCandidates
    };
  };

  chrome.runtime.sendMessage({
    type: "FLOW_PAGE_STATUS",
    detected: isFlow,
    title: document.title
  }).catch(() => {});

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "FLOWPILOT_INSPECT") {
      sendResponse(inspectPage());
      return;
    }
    if (message?.type === "FLOWPILOT_PING_PAGE") {
      sendResponse({ ok: true, isFlow, url: location.href, title: document.title });
    }
  });

  // SPA navigation status refresh.
  let lastUrl = location.href;
  const observer = new MutationObserver(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      chrome.runtime.sendMessage({
        type: "FLOW_PAGE_STATUS",
        detected:
          (location.hostname === "labs.google" && location.pathname.startsWith("/fx/tools/flow")) ||
          (location.hostname === "flow.google.com" &&
            (location.pathname === "/" || location.pathname.startsWith("/project/"))),
        title: document.title
      }).catch(() => {});
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
})();