// FlowPilot Phase 2D (Hardened): Connect Key Management
// Generates, hashes, verifies, revokes, and regenerates per-client Connect Keys.
// Uses Web Crypto API (compatible with Chrome MV3 and Node 20+).

export const KEY_PREFIX = "fp_live_";
export const ALL_SCOPES = Object.freeze(["inspect", "prompt", "generate", "download"]);
export const DEFAULT_SCOPES = Object.freeze(["inspect"]);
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

function constantTimeEqualHex64(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== 64 || b.length !== 64) return false;
  let diff = 0;
  for (let i = 0; i < 64; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

const ISO_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function isValidIsoUtc(value) {
  return typeof value === "string" && ISO_UTC_REGEX.test(value) && !Number.isNaN(Date.parse(value));
}

export function isValidKeyRecord(record) {
  if (!record || typeof record !== "object") return false;
  if (typeof record.id !== "string" || !record.id) return false;
  if (typeof record.name !== "string" || !record.name.trim()) return false;
  if (!SUPPORTED_CLIENTS.includes(record.client)) return false;
  if (typeof record.keyPrefix !== "string" || !record.keyPrefix.startsWith(KEY_PREFIX)) return false;
  if (typeof record.keyHash !== "string" || !/^[0-9a-f]{64}$/i.test(record.keyHash)) return false;
  if (!Array.isArray(record.scopes) || !record.scopes.every((s) => ALL_SCOPES.includes(s))) return false;
  if (!isValidIsoUtc(record.createdAt)) return false;
  if (record.lastUsedAt !== null && !isValidIsoUtc(record.lastUsedAt)) return false;
  if (record.revokedAt !== null && !isValidIsoUtc(record.revokedAt)) return false;
  if (record.expiresAt !== null && record.expiresAt !== undefined && !isValidIsoUtc(record.expiresAt)) return false;
  return true;
}

export async function hashConnectKey(plaintextKey) {
  if (typeof plaintextKey !== "string" || !plaintextKey) {
    throw new TypeError("plaintextKey must be a non-empty string.");
  }
  const encoded = new TextEncoder().encode(plaintextKey);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return toHex(digest);
}

/**
 * Generate a new Connect Key with least-privilege default scope (["inspect"]).
 * Returns { record, plaintextKey } — plaintextKey is shown once and never stored in record.
 */
export async function generateConnectKey({
  name = "External AI Client",
  client = "custom",
  scopes = DEFAULT_SCOPES,
  expiresAt = null
} = {}) {
  if (typeof client !== "string" || !SUPPORTED_CLIENTS.includes(client)) {
    throw new RangeError(`Unsupported client "${client}". Expected one of: ${SUPPORTED_CLIENTS.join(", ")}`);
  }
  if (!Array.isArray(scopes)) {
    throw new TypeError("scopes must be an array.");
  }
  for (const scope of scopes) {
    if (typeof scope !== "string" || !ALL_SCOPES.includes(scope)) {
      throw new RangeError(`Unsupported scope "${scope}". Expected one of: ${ALL_SCOPES.join(", ")}`);
    }
  }
  if (expiresAt !== null) {
    const isoUtcRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
    if (typeof expiresAt !== "string" || !isoUtcRegex.test(expiresAt) || Number.isNaN(Date.parse(expiresAt))) {
      throw new TypeError("expiresAt must be null or a valid ISO-8601 UTC timestamp string (e.g. 2026-12-31T23:59:59.000Z).");
    }
  }

  const normalizedScopes = [...new Set(scopes)];
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const plaintextKey = `${KEY_PREFIX}${toBase64Url(randomBytes)}`;
  const keyHash = await hashConnectKey(plaintextKey);
  const keyPrefix = `${KEY_PREFIX}...${plaintextKey.slice(-4)}`;

  const record = {
    id: crypto.randomUUID(),
    name: String(name || "External AI Client").trim().slice(0, 80) || "External AI Client",
    client,
    keyPrefix,
    keyHash,
    scopes: normalizedScopes,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    revokedAt: null,
    expiresAt
  };

  return { record, plaintextKey };
}

/**
 * Verify a plaintext Connect Key against stored records.
 * Rejects malformed records, revoked keys, expired keys, and insufficient scopes.
 */
export async function verifyConnectKey(plaintextKey, records = [], requiredScope = null) {
  if (typeof plaintextKey !== "string" || !plaintextKey.startsWith(KEY_PREFIX) || plaintextKey.length < KEY_PREFIX.length + 16) {
    return { valid: false, reason: "invalid_format", record: null };
  }
  if (!Array.isArray(records)) {
    return { valid: false, reason: "invalid_records", record: null };
  }
  if (requiredScope !== null && (typeof requiredScope !== "string" || !ALL_SCOPES.includes(requiredScope))) {
    return { valid: false, reason: "invalid_scope", record: null };
  }

  const candidateHash = await hashConnectKey(plaintextKey);
  const match = records.find((r) => isValidKeyRecord(r) && constantTimeEqualHex64(r.keyHash, candidateHash));
  if (!match) {
    return { valid: false, reason: "not_found", record: null };
  }
  if (match.revokedAt) {
    return { valid: false, reason: "revoked", record: match };
  }
  if (match.expiresAt && Date.parse(match.expiresAt) <= Date.now()) {
    return { valid: false, reason: "expired", record: match };
  }
  if (requiredScope && !match.scopes.includes(requiredScope)) {
    return { valid: false, reason: "insufficient_scope", record: match };
  }
  return { valid: true, reason: "ok", record: match };
}

export function revokeConnectKey(records = [], id) {
  if (!Array.isArray(records) || typeof id !== "string" || !id) return [];
  const now = new Date().toISOString();
  return records.map((r) => (r?.id === id && !r.revokedAt ? { ...r, revokedAt: now } : r));
}

export function touchConnectKey(records = [], id) {
  if (!Array.isArray(records) || typeof id !== "string" || !id) return [];
  const now = new Date().toISOString();
  return records.map((r) => (r?.id === id ? { ...r, lastUsedAt: now } : r));
}

export async function regenerateConnectKey(records = [], id) {
  if (!Array.isArray(records) || typeof id !== "string" || !id) {
    throw new TypeError("records must be an array and id must be a non-empty string.");
  }
  const existing = records.find((r) => isValidKeyRecord(r) && r.id === id);
  if (!existing) {
    throw new Error(`Connect Key "${id}" not found.`);
  }
  const updated = revokeConnectKey(records, id);
  const { record, plaintextKey } = await generateConnectKey({
    name: existing.name,
    client: existing.client,
    scopes: existing.scopes,
    expiresAt: existing.expiresAt ?? null
  });
  return {
    records: [record, ...updated],
    record,
    plaintextKey
  };
}
