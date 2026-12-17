# FlowPilot Architecture: Universal AI Generation Controller

FlowPilot is a universal Google Flow automation controller. External AI assistants decide **what** to generate and **when**; FlowPilot provides the browser interaction layer to inspect and control the user's authenticated Google Flow session (`flow.google.com` and `labs.google/fx/tools/flow`).

## 1. Integration Architecture

Because external AI assistants cannot all communicate directly with a Chrome extension, FlowPilot separates the **Browser Interaction Adapter** (the MV3 extension) from the **External AI Transport Layer**:

```
External AI Assistants
  ├── Antigravity / Claude  ──▶ MCP Server (stdio / HTTP) ──┐
  ├── ChatGPT / Gemini      ──▶ Local Authenticated HTTP API ┼──▶ Native Messaging / WebSocket Bridge ──▶ FlowPilot MV3 Extension (background.js -> content.js) ──▶ Google Flow DOM
  └── Side Panel UI         ──▶ Extension Messaging ─────────┘
```

### Assistant Compatibility
| Assistant | Primary Integration Path | Notes |
| --- | --- | --- |
| **Antigravity** | MCP Server | Connects directly to FlowPilot MCP tools over stdio or local HTTP. |
| **Claude** | MCP Server | Compatible with Claude Desktop / Claude Code MCP client. |
| **ChatGPT** | Local Authenticated HTTP API | Connects via local bridge / tunnel or custom GPT action with bearer token. |
| **Gemini** | Local Authenticated HTTP API / MCP | Connects via local authenticated HTTP API or MCP-compatible client. |

## 2. Normalized Generation Request Schema

Defined in `FlowPilot/controller.js`:

```json
{
  "type": "image",
  "prompt": "Example prompt",
  "model": null,
  "aspectRatio": "16:9",
  "resolution": null,
  "duration": null,
  "outputCount": 1,
  "referenceAssets": [],
  "requireConfirmation": true
}
```

- `type`: Must be explicitly `"image"` or `"video"`. FlowPilot never silently chooses a mode.
- `model`, `aspectRatio`, `resolution`, `duration`: Validated against live detected Google Flow capabilities (`inspectCapabilities`). No model names or unsupported options are hardcoded.

## 3. Modular Browser Controller Capabilities

All browser operations are structured as modular capabilities (defined in `FlowPilot/controller.js`):

1. `inspectFlow` — Detect active Flow tab, page type (`project`, `home`, `labs`), and prompt/generation controls.
2. `inspectCapabilities` — Inspect live settings, available modes (`Image`, `Video`), models, aspect ratios, resolutions, durations, and output counts.
3. `insertPrompt` — Insert prompt text into the live Flow prompt editor.
4. `verifyPrompt` — Read back the prompt editor contents to confirm exact insertion.
5. `selectGenerationMode` — Explicitly select `Image` or `Video` mode when requested.
6. `selectModel` — Select a model from live detected options.
7. `selectSettings` — Apply aspect ratio, resolution, duration, and output count.
8. `validateGenerationRequest` — Validate the normalized request against live capabilities before any generation.
9. `requestGeneration` — Trigger generation only after validation and confirmation rules pass.
10. `monitorGeneration` — Observe generation progress until completion or error.
11. `getGenerationResult` — Return structured metadata for completed media.
12. `downloadMedia` — Download completed image or video outputs.

## 4. Safety & Reliability Rules

- Never silently switch `image` / `video` mode.
- Never generate without validating the request against live capabilities.
- Respect `requireConfirmation` before triggering generation.
- Never bypass authentication, CAPTCHA, quotas, or access controls.
- Never report generation success without observing completion.
- Never silently repeat a generation after an uncertain result (prevents double credit spend).
- Preserve existing project and scene data in `chrome.storage.local`.
