// FlowPilot Phase 2D (Stage B): Connect Key Management
// Generates, hashes, verifies, revokes, and regenerates per-client Connect Keys.
// Uses Web Crypto API (compatible with Chrome MV3 and Node 20+).

export const KEY_PREFIX = "fp_live_";
export const DEFAULT_SCOPES = Object.freeze(["inspect", "prompt", "generate", "download"]);
export const SUPPORTED_CLIENTS = Object.freeze([
  "antigravity",
  "claude",
  "chatgpt",
  "gemini",
  "ollama",
  "custom"
]);

function toBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function toHex(buffer) {
  return [...new Uint8Array(buffer)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function hashConnectKey(plaintextKey) {
  const encoded = new TextEncoder().encode(plaintextKey);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return toHex(digest);
}

/**
 * Generate a new Connect Key.
 * Returns { record, plaintextKey } — plaintextKey is shown once and never stored in record.
 */
export async function generateConnectKey({
  name = "External AI Client",
  client = "custom",
  scopes = DEFAULT_SCOPES
} = {}) {
  const normalizedClient = SUPPORTED_CLIENTS.includes(client) ? client : "custom";
  const normalizedScopes = Array.isArray(scopes)
    ? [...new Set(scopes.filter((s) => DEFAULT_SCOPES.includes(s)))]
    : [...DEFAULT_SCOPES];

  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const plaintextKey = `${KEY_PREFIX}${toBase64Url(randomBytes)}`;
  const keyHash = await hashConnectKey(plaintextKey);
  const keyPrefix = `${KEY_PREFIX}...${plaintextKey.slice(-4)}`;

  const record = {
    id: crypto.randomUUID(),
    name: String(name || "External AI Client").trim().slice(0, 80),
    client: normalizedClient,
    keyPrefix,
    keyHash,
    scopes: normalizedScopes,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    revokedAt: null
  };

  return { record, plaintextKey };
}

/**
 * Verify a plaintext Connect Key against stored records.
 */
export async function verifyConnectKey(plaintextKey, records = [], requiredScope = null) {
  if (typeof plaintextKey !== "string" || !plaintextKey.startsWith(KEY_PREFIX)) {
    return { valid: false, reason: "invalid_format", record: null };
  }
  const candidateHash = await hashConnectKey(plaintextKey);
  const match = records.find((r) => constantTimeEqual(r.keyHash, candidateHash));
  if (!match) {
    return { valid: false, reason: "not_found", record: null };
  }
  if (match.revokedAt) {
    return { valid: false, reason: "revoked", record: match };
  }
  if (requiredScope && !match.scopes.includes(requiredScope)) {
    return { valid: false, reason: "insufficient_scope", record: match };
  }
  return { valid: true, reason: "ok", record: match };
}

export function revokeConnectKey(records = [], id) {
  const now = new Date().toISOString();
  return records.map((r) => (r.id === id && !r.revokedAt ? { ...r, revokedAt: now } : r));
}

export function touchConnectKey(records = [], id) {
  const now = new Date().toISOString();
  return records.map((r) => (r.id === id ? { ...r, lastUsedAt: now } : r));
}

export async function regenerateConnectKey(records = [], id) {
  const existing = records.find((r) => r.id === id);
  if (!existing) {
    throw new Error(`Connect Key "${id}" not found.`);
  }
  const updated = revokeConnectKey(records, id);
  const { record, plaintextKey } = await generateConnectKey({
    name: existing.name,
    client: existing.client,
    scopes: existing.scopes
  });
  return {
    records: [record, ...updated],
    record,
    plaintextKey
  };
}
