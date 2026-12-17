const $ = (id) => document.getElementById(id);
const state = { projects: [], prompts: [], activeProjectId: null, settings: {} };

const uid = () => crypto.randomUUID();
const escapeHtml = (value = "") => String(value).replace(/[&<>"']/g, c => ({
  "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
}[c]));

function toast(message) {
  $("toast").textContent = message;
  $("toast").classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $("toast").classList.remove("show"), 2400);
}

function activeProject() {
  return state.projects.find(p => p.id === state.activeProjectId) || null;
}

async function persist() {
  await chrome.storage.local.set({
    projects: state.projects,
    prompts: state.prompts,
    activeProjectId: state.activeProjectId,
    settings: state.settings
  });
}

function renderProjects() {
  const select = $("projectSelect");
  select.innerHTML = state.projects.length
    ? state.projects.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join("")
    : '<option value="">Create a project to begin</option>';
  select.value = state.activeProjectId || "";
  renderScenes();
}

function renderScenes() {
  const project = activeProject();
  $("projectSummary").textContent = project ? project.name : "No project selected";
  const scenes = project?.scenes || [];
  $("sceneCount").textContent = `${scenes.length} scene${scenes.length === 1 ? "" : "s"}`;
  $("sceneList").innerHTML = scenes.length ? scenes.map((s, i) => `
    <article class="scene-card">
      <div class="scene-top">
        <span class="scene-number">${String(i + 1).padStart(2,"0")}</span>
        <span class="scene-title">${escapeHtml(s.title)}</span>
        <span class="scene-actions">
          <button class="icon-button" data-edit="${escapeHtml(s.id)}" title="Edit scene">✎</button>
          <button class="icon-button" data-delete="${escapeHtml(s.id)}" title="Delete scene">×</button>
        </span>
      </div>
      <p class="scene-prompt">${escapeHtml(s.prompt)}</p>
    </article>`).join("") : `
      <div class="empty-state"><div class="empty-icon">▤</div><strong>Your scene queue is empty</strong><p>Create a project, then add your first scene prompt.</p></div>`;
  $("addSceneBtn").disabled = !project;
}

async function createProject() {
  const name = prompt("Project name:");
  if (!name?.trim()) return;
  const project = { id: uid(), name: name.trim(), createdAt: Date.now(), scenes: [] };
  state.projects.push(project);
  state.activeProjectId = project.id;
  await persist(); renderProjects(); toast("Project created");
}

async function addScene() {
  const project = activeProject();
  if (!project) return toast("Create or select a project first");
  const title = prompt("Scene title:", `Scene ${project.scenes.length + 1}`);
  if (!title?.trim()) return;
  const promptText = prompt("Paste the Google Flow prompt for this scene:");
  if (!promptText?.trim()) return;
  project.scenes.push({ id: uid(), title: title.trim(), prompt: promptText.trim(), status: "queued", createdAt: Date.now() });
  await persist(); renderScenes(); toast("Scene added to queue");
}

async function editScene(id) {
  const scene = activeProject()?.scenes.find(s => s.id === id);
  if (!scene) return;
  const title = prompt("Scene title:", scene.title);
  if (title === null) return;
  const promptText = prompt("Scene prompt:", scene.prompt);
  if (promptText === null) return;
  scene.title = title.trim() || scene.title;
  scene.prompt = promptText.trim();
  await persist(); renderScenes(); toast("Scene updated");
}

async function deleteScene(id) {
  const project = activeProject();
  if (!project || !confirm("Delete this scene?")) return;
  project.scenes = project.scenes.filter(s => s.id !== id);
  await persist(); renderScenes(); toast("Scene deleted");
}

function renderPrompts() {
  $("promptList").innerHTML = state.prompts.length ? state.prompts.map(p => `
    <article class="prompt-card"><strong>${escapeHtml(p.name)}</strong><p>${escapeHtml(p.text)}</p>
    <div style="text-align:right;margin-top:8px"><button class="text-button" data-use-prompt="${escapeHtml(p.id)}">Add to active project →</button>
    <button class="text-button" data-delete-prompt="${escapeHtml(p.id)}">Delete</button></div></article>`).join("") :
    '<div class="empty-state"><strong>No saved prompts yet</strong><p>Save a style prompt to reuse it across projects.</p></div>';
}

async function savePrompt() {
  const name = $("promptName").value.trim();
  const text = $("promptText").value.trim();
  if (!name || !text) return toast("Enter a name and prompt text");
  state.prompts.unshift({ id: uid(), name, text, createdAt: Date.now() });
  $("promptName").value = ""; $("promptText").value = "";
  await persist(); renderPrompts(); toast("Prompt saved");
}

async function usePrompt(id) {
  const saved = state.prompts.find(p => p.id === id);
  const project = activeProject();
  if (!saved) return;
  if (!project) return toast("Create a project first");
  project.scenes.push({ id: uid(), title: saved.name, prompt: saved.text, status: "queued", createdAt: Date.now() });
  await persist(); renderScenes(); document.querySelector('[data-tab="scenes"]').click(); toast("Prompt added as a scene");
}

async function loadSettings() {
  $("automationMode").value = state.settings.automationMode || "full";
  $("interval").value = String(state.settings.generationIntervalSeconds || 8);
  $("reviewBeforeGenerate").checked = state.settings.requireReviewBeforeGenerate !== false;
  $("autoDownload").checked = Boolean(state.settings.autoDownload);
  $("downloadFolder").value = state.settings.downloadFolder || "FlowPilot";
}

async function saveSettings() {
  state.settings = {
    ...state.settings,
    automationMode: $("automationMode").value,
    generationIntervalSeconds: Number($("interval").value),
    requireReviewBeforeGenerate: $("reviewBeforeGenerate").checked,
    autoDownload: $("autoDownload").checked,
    downloadFolder: $("downloadFolder").value.trim() || "FlowPilot"
  };
  await persist(); toast("Settings saved");
}

function isFlowTabUrl(url = "") {
  return (
    url === "https://flow.google.com/" ||
    url.startsWith("https://flow.google.com/project/") ||
    url.startsWith("https://labs.google/fx/tools/flow")
  );
}

async function checkFlow() {
  const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = active[0];
  const detected = isFlowTabUrl(tab?.url || "");
  $("flowStatus").textContent = detected ? "Google Flow detected in this tab" : "Open Google Flow to connect";
  $("flowDot").classList.toggle("online", detected);
}

let lastDiagnostics = "";

function isMissingReceiverError(error) {
  const msg = error?.message || String(error || "");
  return (
    msg.includes("Receiving end does not exist") ||
    msg.includes("Could not establish connection")
  );
}

async function sendMessageToFlowTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    if (!isMissingReceiverError(error)) {
      throw error;
    }

    if (!chrome.scripting?.executeScript) {
      throw new Error(
        "Extension scripting permission is unavailable. Reload FlowPilot and refresh the Google Flow tab."
      );
    }

    try {
      await chrome.scripting.executeScript({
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
      return await chrome.tabs.sendMessage(tabId, message);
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

async function inspectFlowPage() {
  $("diagnosticOutput").textContent = "Inspecting the active tab…";
  $("inspectFlowBtn").disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const tabUrl = tab?.url || "";
    if (!tab?.id || !isFlowTabUrl(tabUrl)) {
      throw new Error("Open a Google Flow page (flow.google.com or labs.google/fx/tools/flow) in the active tab, then inspect again.");
    }
    const result = await sendMessageToFlowTab(tab.id, { type: "FLOWPILOT_INSPECT" });
    if (!result?.isFlow) throw new Error("The active page was not recognized as Google Flow.");
    const summary = {
      page: result.title,
      url: result.url,
      inspectedAt: result.inspectedAt,
      visiblePromptCandidates: result.inputs,
      visibleButtons: result.buttons
    };
    lastDiagnostics = JSON.stringify(summary, null, 2);
    $("diagnosticOutput").textContent =
      `Found ${result.inputs.length} visible input candidate(s) and ${result.buttons.length} visible button(s).\\n\\n` +
      lastDiagnostics;
    $("copyDiagnosticsBtn").disabled = false;
    toast("Flow page inspection complete");
  } catch (error) {
    $("diagnosticOutput").textContent = error.message || String(error);
    $("copyDiagnosticsBtn").disabled = true;
    toast("Could not inspect Flow page");
  } finally {
    $("inspectFlowBtn").disabled = false;
  }
}

async function inspectFlowSettings() {
  $("diagnosticOutput").textContent = "Inspecting open settings menu…";
  $("inspectSettingsBtn").disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const tabUrl = tab?.url || "";
    if (!tab?.id || !isFlowTabUrl(tabUrl)) {
      throw new Error("Open a Google Flow page (flow.google.com or labs.google/fx/tools/flow) in the active tab, then inspect again.");
    }
    const result = await sendMessageToFlowTab(tab.id, { type: "FLOWPILOT_INSPECT_SETTINGS" });
    if (!result?.isFlow) throw new Error("The active page was not recognized as Google Flow.");

    const hasOpenSettings =
      result.visibleTabs?.length > 0 ||
      result.visibleMenuItems?.length > 0 ||
      result.visibleRadioOptions?.length > 0 ||
      result.visibleListboxOptions?.length > 0 ||
      result.visibleDialogsAndPopovers?.length > 0;

    const summary = {
      pageType: result.pageType,
      currentGenerationMode: result.currentGenerationMode,
      currentModel: result.currentModel,
      modelDiagnostic: result.modelDiagnostic,
      currentResolution: result.currentResolution,
      currentAspectRatio: result.currentAspectRatio,
      currentDuration: result.currentDuration,
      currentOutputCount: result.currentOutputCount,
      availableModes: result.availableModes,
      availableModels: result.availableModels,
      availableVideoModels: result.availableVideoModels,
      aspectRatios: result.aspectRatios,
      durationOptions: result.durationOptions,
      outputCountOptions: result.outputCountOptions,
      selectedSettings: result.selectedSettings,
      visibleTabs: result.visibleTabs,
      selectedTabs: result.selectedTabs,
      visibleButtons: result.visibleButtons,
      visibleMenuItems: result.visibleMenuItems,
      visibleRadioOptions: result.visibleRadioOptions,
      visibleListboxOptions: result.visibleListboxOptions,
      visibleDialogsAndPopovers: result.visibleDialogsAndPopovers,
      settingsTrigger: result.settingsTrigger,
      settingsTriggerParents: result.settingsTriggerParents,
      confirmationRequired: result.confirmationRequired
    };
    lastDiagnostics = JSON.stringify(summary, null, 2);

    const headerLines = [
      `Page type: ${result.pageType || "unknown"}`,
      `Selected mode: ${result.currentGenerationMode || "unknown"}`,
      `Selected model: ${result.currentModel ?? "null"}`,
      `Resolution: ${result.currentResolution ?? "null"} | Aspect: ${result.currentAspectRatio ?? "null"} | Duration: ${result.currentDuration ?? "null"} | Count: ${result.currentOutputCount ?? "null"}`,
      `Video models: ${result.availableVideoModels?.length ? result.availableVideoModels.join(", ") : "none"}`,
      `Durations: ${result.durationOptions?.length ? result.durationOptions.join(", ") : "none"}`,
      `Aspect ratios: ${result.aspectRatios?.length ? result.aspectRatios.join(", ") : "none"}`,
      `Output counts: ${result.outputCountOptions?.length ? result.outputCountOptions.join(", ") : "none"}`
    ];
    if (result.modelDiagnostic) {
      headerLines.push(`Model note: ${result.modelDiagnostic}`);
    }
    if (!hasOpenSettings) {
      headerLines.push("Note: Settings menu appears closed. Open the Settings trigger manually in Flow, then click Inspect settings.");
    }

    $("diagnosticOutput").textContent = `${headerLines.join("\n")}\n\n${lastDiagnostics}`;
    $("copyDiagnosticsBtn").disabled = false;
    toast(hasOpenSettings ? "Flow settings inspection complete" : "Settings menu appears closed");
  } catch (error) {
    $("diagnosticOutput").textContent = error.message || String(error);
    $("copyDiagnosticsBtn").disabled = true;
    toast("Could not inspect Flow settings");
  } finally {
    $("inspectSettingsBtn").disabled = false;
  }
}

async function inspectModelDropdown() {
  $("diagnosticOutput").textContent = "Inspecting open model dropdown…";
  $("inspectModelBtn").disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const tabUrl = tab?.url || "";
    if (!tab?.id || !isFlowTabUrl(tabUrl)) {
      throw new Error("Open a Google Flow project in the active tab, then inspect model again.");
    }
    const result = await sendMessageToFlowTab(tab.id, { type: "FLOWPILOT_INSPECT_MODEL_DROPDOWN" });
    if (!result?.isFlow) throw new Error("The active page was not recognized as Google Flow.");

    lastDiagnostics = JSON.stringify(result, null, 2);
    const headerLines = [
      `Page type: ${result.pageType || "unknown"}`,
      `Selected mode: ${result.currentGenerationMode || "unknown"}`,
      `Selected model: ${result.currentModel ?? "null"}`,
      `Available models: ${result.availableModels?.length ? result.availableModels.join(", ") : "none (open model dropdown manually first)"}`
    ];
    $("diagnosticOutput").textContent = `${headerLines.join("\n")}\n\n${lastDiagnostics}`;
    $("copyDiagnosticsBtn").disabled = false;
    toast("Model dropdown inspection complete");
  } catch (error) {
    $("diagnosticOutput").textContent = error.message || String(error);
    $("copyDiagnosticsBtn").disabled = true;
    toast("Could not inspect model dropdown");
  } finally {
    $("inspectModelBtn").disabled = false;
  }
}

function bindEvents() {
  document.querySelectorAll(".tab").forEach(tab => tab.addEventListener("click", () => {
    document.querySelectorAll(".tab,.panel").forEach(el => el.classList.remove("active"));
    tab.classList.add("active");
    $(`panel-${tab.dataset.tab}`).classList.add("active");
  }));
  $("newProjectBtn").addEventListener("click", createProject);
  $("addSceneBtn").addEventListener("click", addScene);
  $("projectSelect").addEventListener("change", async e => {
    state.activeProjectId = e.target.value || null; await persist(); renderScenes();
  });
  $("sceneList").addEventListener("click", e => {
    const edit = e.target.closest("[data-edit]")?.dataset.edit;
    const del = e.target.closest("[data-delete]")?.dataset.delete;
    if (edit) editScene(edit);
    if (del) deleteScene(del);
  });
  $("savePromptBtn").addEventListener("click", savePrompt);
  $("promptList").addEventListener("click", e => {
    const use = e.target.closest("[data-use-prompt]")?.dataset.usePrompt;
    const del = e.target.closest("[data-delete-prompt]")?.dataset.deletePrompt;
    if (use) usePrompt(use);
    if (del) {
      state.prompts = state.prompts.filter(p => p.id !== del);
      persist().then(renderPrompts);
    }
  });
  $("saveSettingsBtn").addEventListener("click", saveSettings);
  $("inspectFlowBtn").addEventListener("click", inspectFlowPage);
  $("inspectSettingsBtn").addEventListener("click", inspectFlowSettings);
  $("inspectModelBtn").addEventListener("click", inspectModelDropdown);
  $("copyDiagnosticsBtn").addEventListener("click", async () => {
    if (!lastDiagnostics) return;
    await navigator.clipboard.writeText(lastDiagnostics);
    toast("Diagnostics copied");
  });
  $("prepareBtn").addEventListener("click", () => {
    const p = activeProject();
    if (!p?.scenes.length) return toast("Add at least one scene first");
    toast(`${p.scenes.length} scenes ready. Generation controls arrive in Phase 2.`);
  });
}

async function init() {
  const data = await chrome.storage.local.get(["projects","prompts","activeProjectId","settings"]);
  state.projects = Array.isArray(data.projects) ? data.projects : [];
  state.prompts = Array.isArray(data.prompts) ? data.prompts : [];
  state.activeProjectId = data.activeProjectId || state.projects[0]?.id || null;
  state.settings = data.settings || { automationMode: "full", generationIntervalSeconds: 8, requireReviewBeforeGenerate: true, autoDownload: false, downloadFolder: "FlowPilot" };
  bindEvents(); renderProjects(); renderPrompts(); await loadSettings(); await checkFlow();
  setInterval(checkFlow, 3000);
}
init().catch(err => { console.error(err); toast("FlowPilot could not initialize"); });