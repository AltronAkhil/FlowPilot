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

  const redactEmails = (value) =>
    typeof value === "string"
      ? value.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]")
      : value;

  const normalizeModeLabel = (label = "") => {
    const cleaned = label.replace(/^(videocam|image|crop_free|chrome_extension)\s+/i, "").trim();
    if (/\b(frames?|ingredients?)\b/i.test(cleaned)) return null;
    const match = cleaned.match(/\b(image|video)\b/i);
    if (!match) return null;
    const word = match[1].toLowerCase();
    return word === "video" ? "Video" : "Image";
  };

  const labelOf = (el) => redactEmails([
    el.getAttribute("aria-label"),
    el.getAttribute("placeholder"),
    el.getAttribute("data-placeholder"),
    el.getAttribute("title"),
    el.innerText,
    el.value
  ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim().slice(0, 180));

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

      const text = redactEmails((el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 140));
      const ariaLabel = redactEmails(el.getAttribute("aria-label") || "");
      const title = redactEmails(el.getAttribute("title") || "");
      const label = [ariaLabel, title, text].filter(Boolean)[0] || labelOf(el);
      const parentEl = el.parentElement;
      const radioGroup = el.closest('[role="radiogroup"]');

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
        parentAriaLabel: redactEmails(parentEl?.getAttribute("aria-label") || ""),
        radioGroupLabel: redactEmails(radioGroup?.getAttribute("aria-label") || "")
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
    const exactModeRegex = /^(image|video)$/i;
    const modeRegex = /\b(image|video|frames?|ingredients?|text to video|text to image|image to video)\b/i;
    const modelRegex = /\b(veo|imagen|nano banana|gemini)\b/i;
    const videoModelRegex = /\b(veo)\b/i;
    const aspectRegex = /(\b\d+:\d+\b|crop_\d+_\d+|\b(landscape|portrait|square)\b)/i;
    const resolutionRegex = /\b(480p|720p|1080p|2k|4k)\b/i;
    const durationRegex = /\b(\d+\s*(?:s|sec|secs|second|seconds))\b/i;
    const countRegex = /(^x[1-9]\d*$|\b[1-9]\d*\s*(outputs?|images?|videos?|results?)\b)/i;
    const confirmRegex = /\b(apply|confirm|save|done|ok)\b/i;

    const availableModes = [...new Set(
      allControls.map((x) => normalizeModeLabel(x.label)).filter(Boolean)
    )];
    const availableModels = uniqueLabels(allControls.filter((x) => modelRegex.test(x.label)));
    const availableVideoModels = uniqueLabels(allControls.filter((x) => videoModelRegex.test(x.label)));
    const rawAspectRatios = uniqueLabels(allControls.filter((x) => aspectRegex.test(x.label)));
    const durationOptions = uniqueLabels(allControls.filter((x) => durationRegex.test(x.label)));
    const outputCountOptions = uniqueLabels(allControls.filter((x) => countRegex.test(x.label)));
    const selectedSettings = allControls.filter((x) => x.selected);
    const confirmationRequired = visibleButtons.some((x) => confirmRegex.test(x.label));

    const resolutionOptions = uniqueLabels(allControls.filter((x) => resolutionRegex.test(x.label)));
    const qualityOptions = uniqueLabels(
      allControls.filter((x) => /\b(low|medium|high|ultra|fast|quality)\b/i.test(x.label))
    );
    const capabilityStatus = {
      models: availableModels.length > 0 ? "discovered" : "not_inspected_nested_dropdown",
      videoModels:
        currentGenerationMode === "image"
          ? "inactive_mode_image"
          : availableVideoModels.length > 0
            ? "discovered"
            : "not_inspected_nested_dropdown",
      durations:
        currentGenerationMode === "image"
          ? "inactive_mode_image"
          : durationOptions.length > 0
            ? "discovered"
            : "unavailable_in_current_view"
    };
    const triggerText = settingsTrigger?.text || "";
    const triggerDurationMatch = triggerText.match(/\b(\d+\s*s)\b/i);
    if (triggerDurationMatch && !durationOptions.includes(triggerDurationMatch[1])) {
      durationOptions.push(triggerDurationMatch[1]);
    }

    // Mode detection priority:
    // 1. Selected Image/Video radio option
    // 2. Selected Image/Video tab
    // 3. Explicit settings trigger text
    // 4. Model-name fallback
    // 5. "unknown"
    const selectedModeRadio = visibleRadioOptions.find(
      (x) => x.selected && normalizeModeLabel(x.label)
    );
    const selectedModeTab = selectedTabs.find(
      (x) => normalizeModeLabel(x.label)
    );
    const selectedModelItem = selectedSettings.find((x) => modelRegex.test(x.label));

    let currentGenerationMode = "unknown";
    if (selectedModeRadio) {
      currentGenerationMode = normalizeModeLabel(selectedModeRadio.label).toLowerCase();
    } else if (selectedModeTab) {
      currentGenerationMode = normalizeModeLabel(selectedModeTab.label).toLowerCase();
    } else if (/\bvideo\b/i.test(triggerText)) {
      currentGenerationMode = "video";
    } else if (/\bimage\b/i.test(triggerText)) {
      currentGenerationMode = "image";
    } else if (selectedModelItem) {
      if (/veo/i.test(selectedModelItem.label)) currentGenerationMode = "video";
      else if (/imagen|nano banana/i.test(selectedModelItem.label)) currentGenerationMode = "image";
    }

    const triggerModelMatch = triggerText.match(/(?:Nano Banana|Veo|Imagen|Gemini)[^,\n·]*/i);
    const currentModel =
      selectedModelItem?.label ||
      (triggerModelMatch ? triggerModelMatch[0].replace(/\s+(crop_\S+|x\d+).*$/i, "").trim() : null);
    const modelDiagnostic = currentModel
      ? null
      : "Model name not visible in current settings view; needs further inspection.";

    const normalizeAspect = (val) => {
      if (!val) return null;
      const cropMatch = val.match(/crop_(\d+)_(\d+)/i);
      if (cropMatch) return `${cropMatch[1]}:${cropMatch[2]}`;
      const ratioMatch = val.match(/\b(\d+:\d+)\b/);
      return ratioMatch ? ratioMatch[1] : val;
    };

    const selectedResolution = selectedSettings.find((x) => resolutionRegex.test(x.label))?.label.match(resolutionRegex)?.[1] ||
      triggerText.match(resolutionRegex)?.[1] ||
      null;
    const selectedAspectRaw = selectedSettings.find((x) => aspectRegex.test(x.label))?.label ||
      triggerText.match(aspectRegex)?.[0] ||
      null;
    const currentAspectRatio = normalizeAspect(selectedAspectRaw);
    const currentDuration = selectedSettings.find((x) => durationRegex.test(x.label))?.label.match(durationRegex)?.[1] ||
      triggerDurationMatch?.[1] ||
      null;
    const currentOutputCount = selectedSettings.find((x) => countRegex.test(x.label))?.label.match(/\b(x[1-9]\d*)\b/i)?.[1] ||
      triggerText.match(/\b(x[1-9]\d*)\b/i)?.[1] ||
      null;

    const aspectRatios = [...new Set(rawAspectRatios.map(normalizeAspect).filter(Boolean))];
    if (currentAspectRatio && !aspectRatios.includes(currentAspectRatio)) {
      aspectRatios.push(currentAspectRatio);
    }

    return {
      isFlow: isFlowUrl(),
      pageType: getPageType(),
      url: location.href,
      inspectedAt: new Date().toISOString(),
      settingsTrigger,
      settingsTriggerParents,
      currentGenerationMode,
      currentModel,
      modelDiagnostic,
      currentResolution: selectedResolution,
      currentAspectRatio,
      currentDuration,
      currentOutputCount,
      availableModes,
      availableModels,
      availableVideoModels,
      aspectRatios,
      resolutionOptions,
      qualityOptions,
      durationOptions,
      outputCountOptions,
      capabilityStatus,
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

  const inspectModelDropdown = () => {
    const settings = inspectSettings();
    const modelCandidates = [
      ...settings.visibleListboxOptions,
      ...settings.visibleMenuItems,
      ...settings.visibleRadioOptions,
      ...settings.visibleButtons
    ].filter((x) => /\b(veo|imagen|nano banana|gemini|fast|quality|standard|pro|ultra)\b/i.test(x.label));

    const seenLabels = new Set();
    const visibleModelOptions = [];
    for (const item of modelCandidates) {
      if (seenLabels.has(item.label)) continue;
      seenLabels.add(item.label);
      visibleModelOptions.push(item);
    }

    const selectedModel = visibleModelOptions.find((x) => x.selected)?.label || settings.currentModel || null;

    return {
      isFlow: settings.isFlow,
      pageType: settings.pageType,
      url: settings.url,
      inspectedAt: new Date().toISOString(),
      currentGenerationMode: settings.currentGenerationMode,
      currentModel: selectedModel,
      availableModels: visibleModelOptions.map((x) => x.label),
      visibleModelOptions,
      visibleDialogsAndPopovers: settings.visibleDialogsAndPopovers
    };
  };

  const hasOpenSettingsUi = (snapshot) =>
    Boolean(
      snapshot &&
      (snapshot.visibleDialogsAndPopovers?.length > 0 ||
        snapshot.visibleRadioOptions?.length > 0 ||
        snapshot.visibleTabs?.length > 0 ||
        snapshot.visibleMenuItems?.length > 0 ||
        snapshot.visibleListboxOptions?.length > 0)
    );

  const inspectSettingsWithAutoOpen = async () => {
    const initial = inspectSettings();
    if (hasOpenSettingsUi(initial)) {
      return initial;
    }

    const trigger =
      document.querySelector('button[aria-label="Settings trigger"], [role="button"][aria-label="Settings trigger"]') ||
      [...document.querySelectorAll('button, [role="button"]')].find(
        (el) => visible(el) && /settings/i.test(el.getAttribute("aria-label") || "")
      ) ||
      null;

    if (!trigger || trigger.disabled || trigger.getAttribute("aria-disabled") === "true") {
      return initial;
    }

    let openedByUs = false;
    try {
      trigger.click();
      openedByUs = true;

      const deadline = Date.now() + 700;
      let snapshot = inspectSettings();
      while (!hasOpenSettingsUi(snapshot) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
        snapshot = inspectSettings();
      }
      return snapshot;
    } finally {
      if (openedByUs) {
        try {
          if (trigger.getAttribute("aria-expanded") === "true") {
            trigger.click();
          } else {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          }
        } catch {
          // Best-effort UI restore
        }
      }
    }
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
      if (message?.autoOpen) {
        inspectSettingsWithAutoOpen().then(sendResponse);
        return true;
      }
      sendResponse(inspectSettings());
      return;
    }
    if (message?.type === "FLOWPILOT_INSPECT_MODEL_DROPDOWN") {
      sendResponse(inspectModelDropdown());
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
    const hasOpenSettingsUi = (snapshot) =>
    Boolean(
      snapshot &&
      (snapshot.visibleDialogsAndPopovers?.length > 0 ||
        snapshot.visibleRadioOptions?.length > 0 ||
        snapshot.visibleTabs?.length > 0 ||
        snapshot.visibleMenuItems?.length > 0 ||
        snapshot.visibleListboxOptions?.length > 0)
    );

  const inspectSettingsWithAutoOpen = async () => {
    const initial = inspectSettings();
    if (hasOpenSettingsUi(initial)) {
      return initial;
    }

    const trigger =
      document.querySelector('button[aria-label="Settings trigger"], [role="button"][aria-label="Settings trigger"]') ||
      [...document.querySelectorAll('button, [role="button"]')].find(
        (el) => visible(el) && /settings/i.test(el.getAttribute("aria-label") || "")
      ) ||
      null;

    if (!trigger || trigger.disabled || trigger.getAttribute("aria-disabled") === "true") {
      return initial;
    }

    let openedByUs = false;
    try {
      trigger.click();
      openedByUs = true;

      const deadline = Date.now() + 700;
      let snapshot = inspectSettings();
      while (!hasOpenSettingsUi(snapshot) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
        snapshot = inspectSettings();
      }
      return snapshot;
    } finally {
      if (openedByUs) {
        try {
          if (trigger.getAttribute("aria-expanded") === "true") {
            trigger.click();
          } else {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          }
        } catch {
          // Best-effort UI restore
        }
      }
    }
  };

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