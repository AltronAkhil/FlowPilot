# FlowPilot — Phase 1

FlowPilot is a Microsoft Edge / Chromium Manifest V3 extension foundation for organizing Google Flow projects and scene prompts.

## Phase 1 includes

- MV3 service worker and side panel
- Google Flow page detection (read-only)
- Project creation and selection
- Scene queue with add, edit and delete
- Reusable prompt library
- Settings for the planned full-automation workflow
- Local persistence using `chrome.storage.local`

## Important scope boundary

Phase 1 does **not** click Generate, automate downloads, inspect private endpoints, or bypass Google sign-in, CAPTCHAs, quotas, or other access controls. Those controls are intentionally deferred until the Flow page interaction layer is implemented and tested in Phase 2.

## Install in Microsoft Edge

1. Extract `FlowPilot-Phase1.zip`.
2. Open `edge://extensions`.
3. Turn on **Developer mode**.
4. Select **Load unpacked**.
5. Choose the extracted `FlowPilot` folder (the folder containing `manifest.json`).
6. Open `https://labs.google/fx/tools/flow`.
7. Click the FlowPilot extension icon. The side panel should open.
8. Create a project and add scenes.

## Install in Google Chrome

The same unpacked extension can be loaded at `chrome://extensions` with Developer mode enabled.

## Project structure

```text
FlowPilot/
├── manifest.json
├── background.js
├── content.js
├── sidepanel.html
├── sidepanel.js
├── styles.css
├── README.md
└── assets/
    ├── icon16.png
    ├── icon32.png
    ├── icon48.png
    └── icon128.png
```

## Storage model

- `settings`: automation preferences
- `projects`: project records and ordered scenes
- `prompts`: reusable prompt records
- `activeProjectId`: selected project

Everything is stored locally in the browser profile. No external server or API key is required for Phase 1.

## Next phase

Phase 2 will add a carefully isolated Flow page adapter, UI readiness checks, prompt insertion, generation-state observation, retry policy, and user-configurable confirmation checkpoints. Google Flow's UI may change, so selectors must be tested against the current interface rather than assumed to be stable.


## Phase 2A — Flow UI inspection

The Scenes tab now includes **Inspect page**. Open Google Flow in the active Edge tab, then run the inspection. It reports visible text inputs and buttons (labels, placeholders, roles and disabled state). It does not enter prompts, click Generate, or consume credits.

This inspection is required because Google Flow's web UI can change and its exact live DOM must be verified before reliable automation is added.

### Updating an already-installed extension

1. Extract the new Phase 2 ZIP.
2. Open `edge://extensions`.
3. Find FlowPilot and click **Reload** (or remove the old unpacked folder and load the new folder).
4. Refresh the Google Flow tab.
5. Open the FlowPilot side panel and select **Inspect page**.
6. Copy the diagnostics and share them for the next implementation step.


## Flow domain migration fix

FlowPilot now supports both the original `labs.google/fx/tools/flow` host and the migrated `flow.google.com` host, including project URLs such as `https://flow.google.com/project/<project-id>`.

If the extension was already installed, load this updated folder (or replace the previous folder), click **Reload** on `edge://extensions`, then refresh the Google Flow project tab. The content script must be re-injected after the extension update.
