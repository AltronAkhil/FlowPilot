// FlowPilot Phase 2A: Flow UI adapter.
// Detects likely prompt controls and generation buttons. It does not submit
// generations during diagnostics. Actual automation is enabled only after the
// live Flow DOM has been inspected and selectors verified.

(() => {
  if (window.__flowPilotInstalled) return;
  window.__flowPilotInstalled = true;

  const isFlowUrl = () =>
    (location.hostname === "labs.google" &&
      location.pathname.startsWith("/fx/tools/flow")) ||
    (location.hostname === "flow.google.com" &&
      (location.pathname === "/" || location.pathname.startsWith("/project/")));

  const getPageType = () => {
    if (location.hostname === "flow.google.com") {
      if (location.pathname.startsWith("/project/")) return "project";
      if (location.pathname === "/") return "home";
    }
    if (location.hostname === "labs.google" && location.pathname.startsWith("/fx/tools/flow")) {
      return "labs";
    }
    return "unknown";
  };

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
      isFlow: isFlowUrl(),
      pageType: getPageType(),
      url: location.href,
      title: document.title,
      inspectedAt: new Date().toISOString(),
      inputs: inputCandidates,
      buttons: buttonCandidates
    };
  };

  const inspectSettings = () => {
    const trigger =
      document.querySelector('button[aria-label="Settings trigger"], [role="button"][aria-label="Settings trigger"]') ||
      [...document.querySelectorAll('button, [role="button"]')].find(
        (el) => visible(el) && /settings/i.test(el.getAttribute("aria-label") || "")
      ) ||
      null;

    const settingsTrigger = trigger
      ? {
          tag: trigger.tagName.toLowerCase(),
          role: trigger.getAttribute("role") || "",
          ariaLabel: trigger.getAttribute("aria-label") || "",
          ariaExpanded: trigger.getAttribute("aria-expanded") || "",
          ariaHaspopup: trigger.getAttribute("aria-haspopup") || "",
          ariaControls: trigger.getAttribute("aria-controls") || "",
          text: labelOf(trigger),
          disabled: Boolean(trigger.disabled || trigger.getAttribute("aria-disabled") === "true")
        }
      : null;

    const settingsTriggerParents = [];
    let parent = trigger?.parentElement || null;
    for (let i = 0; i < 4 && parent; i += 1) {
      settingsTriggerParents.push({
        depth: i + 1,
        tag: parent.tagName.toLowerCase(),
        role: parent.getAttribute("role") || "",
        ariaLabel: parent.getAttribute("aria-label") || "",
        classHint: String(parent.className || "").toString().slice(0, 120)
      });
      parent = parent.parentElement;
    }

    const controlSelector = [
      '[role="menu"] [role="menuitem"]',
      '[role="menu"] [role="menuitemradio"]',
      '[role="menu"] [role="menuitemcheckbox"]',
      '[role="menuitem"]',
      '[role="menuitemradio"]',
      '[role="menuitemcheckbox"]',
      '[role="radio"]',
      '[role="tab"]',
      '[role="option"]',
      '[role="switch"]',
      '[role="checkbox"]',
      '[role="dialog"] button',
      '[role="menu"] button',
      '[role="listbox"] button'
    ].join(", ");

    const seen = new Set();
    const visibleMenuItems = [];
    for (const el of document.querySelectorAll(controlSelector)) {
      if (seen.has(el) || !visible(el)) continue;
      seen.add(el);
      const ariaSelected = el.getAttribute("aria-selected");
      const ariaChecked = el.getAttribute("aria-checked");
      const ariaPressed = el.getAttribute("aria-pressed");
      const selected =
        ariaSelected === "true" ||
        ariaChecked === "true" ||
        ariaPressed === "true" ||
        Boolean(el.checked);

      const text = (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 180);
      const ariaLabel = el.getAttribute("aria-label") || "";
      const label = labelOf(el);
      if (!label && !ariaLabel && !text) continue;

      visibleMenuItems.push({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role") || "",
        controlType: el.getAttribute("role") || el.tagName.toLowerCase(),
        label,
        ariaLabel,
        text,
        selected,
        ariaSelected: ariaSelected || "",
        ariaChecked: ariaChecked || "",
        ariaPressed: ariaPressed || "",
        ariaExpanded: el.getAttribute("aria-expanded") || "",
        ariaCurrent: el.getAttribute("aria-current") || "",
        disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true")
      });
    }

    const uniqueLabels = (items) => [...new Set(items.map((x) => x.label || x.text).filter(Boolean))];
    const modeRegex = /\b(image|video|frames?|ingredients?|text to video|text to image|image to video)\b/i;
    const modelRegex = /\b(veo|imagen|nano banana|gemini|model)\b/i;
    const aspectRegex = /(\b\d+:\d+\b|crop_\d+_\d+|\b(landscape|portrait|square)\b)/i;
    const durationRegex = /(\b\d+\s*(s|sec|secs|second|seconds)\b|\bduration\b)/i;
    const countRegex = /(^x[1-9]\d*$|\b[1-9]\d*\s*(outputs?|images?|videos?|results?)\b)/i;
    const confirmRegex = /\b(apply|confirm|save|done|ok)\b/i;

    const availableModes = uniqueLabels(visibleMenuItems.filter((x) => modeRegex.test(x.label)));
    const availableModels = uniqueLabels(visibleMenuItems.filter((x) => modelRegex.test(x.label)));
    const aspectRatios = uniqueLabels(visibleMenuItems.filter((x) => aspectRegex.test(x.label)));
    const durationOptions = uniqueLabels(visibleMenuItems.filter((x) => durationRegex.test(x.label)));
    const outputCountOptions = uniqueLabels(visibleMenuItems.filter((x) => countRegex.test(x.label)));
    const selectedSettings = visibleMenuItems.filter((x) => x.selected);
    const confirmationRequired = visibleMenuItems.some(
      (x) => (x.role === "button" || x.tag === "button") && confirmRegex.test(x.label)
    );

    const triggerText = settingsTrigger?.text || "";
    const selectedModeItem = selectedSettings.find((x) => modeRegex.test(x.label));
    const selectedModelItem = selectedSettings.find((x) => modelRegex.test(x.label));
    const inferredMode = selectedModeItem?.label ||
      (/veo/i.test(triggerText) ? "video" : /nano banana|imagen/i.test(triggerText) ? "image" : "");
    const inferredModel = selectedModelItem?.label ||
      (triggerText.match(/(?:Nano Banana|Veo|Imagen|Gemini)[^,\n]*/i)?.[0]?.replace(/\s+(crop_\S+|x\d+).*$/i, "").trim() || "");

    return {
      isFlow: isFlowUrl(),
      pageType: getPageType(),
      url: location.href,
      inspectedAt: new Date().toISOString(),
      settingsTrigger,
      settingsTriggerParents,
      currentGenerationMode: inferredMode,
      currentModel: inferredModel,
      availableModes,
      availableModels,
      aspectRatios,
      durationOptions,
      outputCountOptions,
      selectedSettings,
      visibleMenuItems,
      confirmationRequired
    };
  };

  chrome.runtime.sendMessage({
    type: "FLOW_PAGE_STATUS",
    detected: isFlowUrl(),
    title: document.title
  }).catch(() => {});

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "FLOWPILOT_INSPECT") {
      sendResponse(inspectPage());
      return;
    }
    if (message?.type === "FLOWPILOT_INSPECT_SETTINGS") {
      sendResponse(inspectSettings());
      return;
    }
    if (message?.type === "FLOWPILOT_PING_PAGE") {
      sendResponse({ ok: true, isFlow: isFlowUrl(), pageType: getPageType(), url: location.href, title: document.title });
    }
  });

  // SPA navigation status refresh.
  let lastUrl = location.href;
  const observer = new MutationObserver(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      chrome.runtime.sendMessage({
        type: "FLOW_PAGE_STATUS",
        detected: isFlowUrl(),
        title: document.title
      }).catch(() => {});
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
})();