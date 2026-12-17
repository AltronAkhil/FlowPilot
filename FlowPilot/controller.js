// FlowPilot Universal AI Generation Controller Interface
// Defines the normalized generation request schema and modular browser controller capabilities.
// External AI assistants (Antigravity, Claude, ChatGPT, Gemini) interact through this contract
// via MCP, local authenticated HTTP API, or browser extension messaging.

export const GENERATION_TYPES = Object.freeze(["image", "video"]);

export const CONTROLLER_CAPABILITIES = Object.freeze([
  "inspectFlow",
  "inspectCapabilities",
  "insertPrompt",
  "verifyPrompt",
  "selectGenerationMode",
  "selectModel",
  "selectSettings",
  "validateGenerationRequest",
  "requestGeneration",
  "monitorGeneration",
  "getGenerationResult",
  "downloadMedia"
]);

/**
 * Create a normalized, generation-neutral request object.
 * Never assumes a default mode; `type` must be explicitly "image" or "video".
 */
export function createGenerationRequest(input = {}) {
  return {
    type: input.type || null,
    prompt: typeof input.prompt === "string" ? input.prompt : "",
    model: input.model ?? null,
    aspectRatio: input.aspectRatio ?? null,
    resolution: input.resolution ?? null,
    duration: input.duration ?? null,
    outputCount: Number.isInteger(input.outputCount) && input.outputCount > 0 ? input.outputCount : 1,
    referenceAssets: Array.isArray(input.referenceAssets) ? input.referenceAssets : [],
    requireConfirmation: input.requireConfirmation !== false
  };
}

/**
 * Validate a normalized generation request against live detected Flow capabilities.
 * Does not hardcode model names or unsupported options.
 */
export function validateGenerationRequest(request, liveCapabilities = null) {
  const errors = [];
  if (!request || typeof request !== "object") {
    return { valid: false, errors: ["Request must be an object."] };
  }
  if (!GENERATION_TYPES.includes(request.type)) {
    errors.push('Request "type" must be explicitly "image" or "video".');
  }
  if (!request.prompt || !request.prompt.trim()) {
    errors.push('Request "prompt" must be a non-empty string.');
  }
  if (!Number.isInteger(request.outputCount) || request.outputCount < 1) {
    errors.push('Request "outputCount" must be a positive integer.');
  }

  if (liveCapabilities) {
    if (request.model && Array.isArray(liveCapabilities.availableModels) &&
        liveCapabilities.availableModels.length > 0 &&
        !liveCapabilities.availableModels.includes(request.model)) {
      errors.push(`Model "${request.model}" is not in detected availableModels.`);
    }
    if (request.aspectRatio && Array.isArray(liveCapabilities.aspectRatios) &&
        liveCapabilities.aspectRatios.length > 0 &&
        !liveCapabilities.aspectRatios.includes(request.aspectRatio)) {
      errors.push(`Aspect ratio "${request.aspectRatio}" is not in detected aspectRatios.`);
    }
    if (request.duration && Array.isArray(liveCapabilities.durationOptions) &&
        liveCapabilities.durationOptions.length > 0 &&
        !liveCapabilities.durationOptions.includes(request.duration)) {
      errors.push(`Duration "${request.duration}" is not in detected durationOptions.`);
    }
  }

  return {
    valid: errors.length === 0,
    errors
  };
}
