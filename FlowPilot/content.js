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

    const summarizeControl = (el) => {
      const ariaSelected = el.getAttribute("aria-selected");
      const ariaChecked = el.getAttribute("aria-checked");
      const ariaPressed = el.getAttribute("aria-pressed");
      const selected =
        ariaSelected === "true" ||
        ariaChecked === "true" ||
        ariaPressed === "true" ||
        Boolean(el.checked);

      const text = (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 140);
      const ariaLabel = el.getAttribute("aria-label") || "";
      const title = el.getAttribute("title") || "";
      const label = [ariaLabel, title, text].filter(Boolean)[0] || labelOf(el);
      const parentEl = el.parentElement;

      return {
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role") || "",
        label,
        ariaLabel,
        title,
        text,
        selected,
        ariaSelected: ariaSelected || "",
        ariaChecked: ariaChecked || "",
        ariaPressed: ariaPressed || "",
        ariaExpanded: el.getAttribute("aria-expanded") || "",
        disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
        parentRole: parentEl?.getAttribute("role") || "",
        parentAriaLabel: parentEl?.getAttribute("aria-label") || ""
      };
    };

    const collectVisible = (selector) => {
      const seen = new Set();
      const out = [];
      for (const el of document.querySelectorAll(selector)) {
        if (seen.has(el) || !visible(el)) continue;
        seen.add(el);
        const item = summarizeControl(el);
        if (item.label || item.ariaLabel || item.text || item.title) {
          out.push(item);
        }
      }
      return out;
    };

    const visibleTabs = collectVisible('[role="tab"]');
    const selectedTabs = visibleTabs.filter((x) => x.selected);
    const visibleRadioOptions = collectVisible('[role="radio"], [role="menuitemradio"]');
    const visibleListboxOptions = collectVisible('[role="option"], [role="listbox"] button');
    const visibleMenuItems = collectVisible(
      '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="switch"], [role="checkbox"]'
    );
    const visibleButtons = collectVisible(
      '[role="dialog"] button, [role="menu"] button, [role="listbox"] button, [data-state="open"] button'
    );
    const visibleDialogsAndPopovers = [...document.querySelectorAll(
      '[role="dialog"], [role="menu"], [role="listbox"], [aria-modal="true"], [data-state="open"]'
    )]
      .filter(visible)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role") || "",
        ariaLabel: el.getAttribute("aria-label") || "",
        dataState: el.getAttribute("data-state") || ""
      }));

    const allControls = [
      ...visibleTabs,
      ...visibleRadioOptions,
      ...visibleListboxOptions,
      ...visibleMenuItems,
      ...visibleButtons
    ];

    const uniqueLabels = (items) => [...new Set(items.map((x) => x.label || x.text).filter(Boolean))];
    const modeRegex = /\b(image|video|frames?|ingredients?|text to video|text to image|image to video)\b/i;
    const modelRegex = /\b(veo|imagen|nano banana|gemini|model)\b/i;
    const videoModelRegex = /\b(veo)\b/i;
    const aspectRegex = /(\b\d+:\d+\b|crop_\d+_\d+|\b(landscape|portrait|square)\b)/i;
    const durationRegex = /(\b\d+\s*(s|sec|secs|second|seconds)\b|\bduration\b)/i;
    const countRegex = /(^x[1-9]\d*$|\b[1-9]\d*\s*(outputs?|images?|videos?|results?)\b)/i;
    const confirmRegex = /\b(apply|confirm|save|done|ok)\b/i;

    const availableModes = uniqueLabels(allControls.filter((x) => modeRegex.test(x.label)));
    const availableModels = uniqueLabels(allControls.filter((x) => modelRegex.test(x.label)));
    const availableVideoModels = uniqueLabels(allControls.filter((x) => videoModelRegex.test(x.label)));
    const aspectRatios = uniqueLabels(allControls.filter((x) => aspectRegex.test(x.label)));
    const durationOptions = uniqueLabels(allControls.filter((x) => durationRegex.test(x.label)));
    const outputCountOptions = uniqueLabels(allControls.filter((x) => countRegex.test(x.label)));
    const selectedSettings = allControls.filter((x) => x.selected);
    const confirmationRequired = visibleButtons.some((x) => confirmRegex.test(x.label));

    // Mode detection: Image/Video tab state is primary source of truth.
    const selectedModeTab = selectedTabs.find((x) => /\b(image|video)\b/i.test(x.label));
    const selectedModelItem = selectedSettings.find((x) => modelRegex.test(x.label));
    const triggerText = settingsTrigger?.text || "";

    let currentGenerationMode = "unknown";
    if (selectedModeTab) {
      currentGenerationMode = /video/i.test(selectedModeTab.label) ? "video" : "image";
    } else if (selectedModelItem) {
      if (/veo/i.test(selectedModelItem.label)) currentGenerationMode = "video";
      else if (/imagen|nano banana/i.test(selectedModelItem.label)) currentGenerationMode = "image";
    } else if (/veo/i.test(triggerText)) {
      currentGenerationMode = "video";
    }

    const currentModel =
      selectedModelItem?.label ||
      (triggerText.match(/(?:Nano Banana|Veo|Imagen|Gemini)[^,\n]*/i)?.[0]?.replace(/\s+(crop_\S+|x\d+).*$/i, "").trim() || "");

    return {
      isFlow: isFlowUrl(),
      pageType: getPageType(),
      url: location.href,
      inspectedAt: new Date().toISOString(),
      settingsTrigger,
      settingsTriggerParents,
      currentGenerationMode,
      currentModel,
      availableModes,
      availableModels,
      availableVideoModels,
      aspectRatios,
      durationOptions,
      outputCountOptions,
      selectedSettings,
      visibleTabs,
      selectedTabs,
      visibleButtons,
      visibleMenuItems,
      visibleRadioOptions,
      visibleListboxOptions,
      visibleDialogsAndPopovers,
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

  // SPA navigation status refresh (debounced).
  let lastUrl = location.href;
  let navTimer = null;
  const notifyUrlChange = () => {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    chrome.runtime.sendMessage({
      type: "FLOW_PAGE_STATUS",
      detected: isFlowUrl(),
      pageType: getPageType(),
      title: document.title
    }).catch(() => {});
  };

  const scheduleUrlCheck = () => {
    if (navTimer) clearTimeout(navTimer);
    navTimer = setTimeout(notifyUrlChange, 250);
  };

  window.addEventListener("popstate", notifyUrlChange);
  window.addEventListener("hashchange", notifyUrlChange);
  const observer = new MutationObserver(scheduleUrlCheck);
  observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
})();