# FlowPilot Phase 2D — Connect Key Security Model & API Contract

## 1. Proposed File Structure

```
FlowPilot/
├── ARCHITECTURE.md          # Universal controller architecture
├── CONNECT_KEY_SPEC.md      # Connect Key security model & API contract (Stage A)
├── connectKeys.js           # Key generation, hashing, verification, revocation (Stage B)
├── controller.js            # Normalized generation request & capability contract
├── tests/
│   └── connectKeys.test.mjs # Unit tests for Connect Key lifecycle
├── manifest.json
├── background.js
├── content.js
├── sidepanel.html
└── sidepanel.js
```

Future stages will add:
- `server/httpApi.mjs` — Authenticated local HTTP API (Stage C)
- `server/mcpServer.mjs` — MCP server for Antigravity / Claude (Stage D)
- `server/bridge.mjs` — Native Messaging / WebSocket bridge to extension (Stage E)
- `docs/CLIENTS.md` — Setup instructions for Antigravity, Claude, ChatGPT, Gemini, and Ollama (Stage F)

## 2. Connect Key Security Model

1. **Key Format:** `fp_live_<43-char-base64url>` (256 bits of CSPRNG entropy).
2. **One-Time Display:** The plaintext key is returned **only once** upon creation or regeneration. It is never written to `chrome.storage.local` or disk.
3. **Hashed Storage:** Only the SHA-256 hex digest (`keyHash`) and a short display prefix (`keyPrefix`, e.g. `fp_live_...wxyz`) are stored.
4. **Per-Client Keys & Scopes:** Each AI assistant (`antigravity`, `claude`, `chatgpt`, `gemini`, `ollama`, `custom`) gets its own key with explicit scopes:
   - `inspect` — Read Flow connection status and live capabilities
   - `prompt` — Insert and verify prompts
   - `generate` — Request generation (subject to validation & confirmation)
   - `download` — Download completed media
5. **Revocation & Regeneration:** Revoking a key sets `revokedAt` and immediately rejects all requests using it. Regenerating revokes the old key and issues a new one.
6. **Isolation:** FlowPilot never exposes Google authentication cookies, session tokens, or account emails.

## 3. Authenticated Local API Contract (Stage C Target)

Base URL: `http://127.0.0.1:<port>/v1`  
Header: `Authorization: Bearer fp_live_...`

| Endpoint | Method | Scope | Description |
| --- | --- | --- | --- |
| `/health` | `GET` | none | Server & extension bridge health |
| `/flow/status` | `GET` | `inspect` | Active Flow tab connection & `pageType` |
| `/flow/capabilities` | `GET` | `inspect` | Live modes, models, aspect ratios, durations, counts |
| `/flow/prompt` | `POST` | `prompt` | Insert and verify prompt text |
| `/flow/generate` | `POST` | `generate` | Validate & request generation (respects `requireConfirmation`) |
| `/flow/status/:jobId` | `GET` | `inspect` | Poll generation progress |
| `/flow/download/:jobId` | `POST` | `download` | Download completed media |
