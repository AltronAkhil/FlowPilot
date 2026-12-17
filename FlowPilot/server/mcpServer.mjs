// FlowPilot Phase 2F: MCP Server (STDIO Transport)
// Exposes the existing Phase 2E Local Authenticated HTTP API as read-only MCP tools:
// - flow_health
// - flow_status
// - flow_capabilities
// All diagnostic logs go to stderr; stdout is reserved strictly for MCP protocol messages.

import { pathToFileURL } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

export const DEFAULT_API_URL = "http://127.0.0.1:3847";
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

export function validateApiUrl(rawUrl = DEFAULT_API_URL) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("FLOWPILOT_API_URL must be a valid URL.");
  }
  if (parsed.protocol !== "http:") {
    throw new Error("FLOWPILOT_API_URL must use http: protocol for local loopback communication.");
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("FLOWPILOT_API_URL must target 127.0.0.1 or localhost only.");
  }
  return parsed.origin;
}

export function createFlowPilotMcpServer({
  apiUrl = process.env.FLOWPILOT_API_URL || DEFAULT_API_URL,
  connectKey = process.env.FLOWPILOT_CONNECT_KEY || "",
  timeoutMs = 10_000,
  maxResponseBytes = 1024 * 1024
} = {}) {
  const baseUrl = validateApiUrl(apiUrl);

  const callApi = async (pathname, { method = "GET", body = null, requireAuth = false } = {}) => {
    if (requireAuth && (!connectKey || typeof connectKey !== "string" || !connectKey.trim())) {
      return {
        isError: true,
        content: [{ type: "text", text: "FLOWPILOT_CONNECT_KEY is not configured for this MCP client." }]
      };
    }

    const headers = {};
    if (requireAuth) {
      headers.Authorization = `Bearer ${connectKey.trim()}`;
    }
    if (body !== null) {
      headers["Content-Type"] = "application/json";
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });

      const rawText = await res.text();
      if (Buffer.byteLength(rawText, "utf8") > maxResponseBytes) {
        return {
          isError: true,
          content: [{ type: "text", text: "FlowPilot API response exceeded maximum allowed size." }]
        };
      }

      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: `FlowPilot API returned malformed JSON (HTTP ${res.status}).` }]
        };
      }

      if (!res.ok) {
        const msg = data?.error?.message || `HTTP ${res.status}`;
        const code = data?.error?.code || "API_ERROR";
        return {
          isError: true,
          content: [{ type: "text", text: `${code} (${res.status}): ${msg}` }]
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }]
      };
    } catch (err) {
      if (err?.name === "AbortError") {
        return {
          isError: true,
          content: [{ type: "text", text: `FlowPilot API request timed out after ${timeoutMs}ms.` }]
        };
      }
      return {
        isError: true,
        content: [{ type: "text", text: "Unable to reach FlowPilot Local HTTP API. Ensure it is running on 127.0.0.1." }]
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const server = new McpServer({
    name: "flowpilot-mcp",
    version: "0.1.0"
  });

  server.registerTool(
    "flow_health",
    {
      description: "Check whether the FlowPilot local HTTP API is running and responding.",
      inputSchema: {},
      annotations: { readOnlyHint: true }
    },
    async () => callApi("/health", { requireAuth: false })
  );

  server.registerTool(
    "flow_status",
    {
      description: "Check the current Google Flow and browser integration status.",
      inputSchema: {},
      annotations: { readOnlyHint: true }
    },
    async () => callApi("/flow/status", { requireAuth: true })
  );

  server.registerTool(
    "flow_capabilities",
    {
      description: "Retrieve the generation capabilities discovered by FlowPilot's Google Flow inspection system.",
      inputSchema: {},
      annotations: { readOnlyHint: true }
    },
    async () => callApi("/flow/capabilities", { requireAuth: true })
  );

  server.registerTool(
    "flow_generate",
    {
      description: "Create a validated Google Flow generation job (requires 'generate' scope and user confirmation by default).",
      inputSchema: {
        type: z.enum(["image", "video"]),
        prompt: z.string().min(1),
        model: z.string().nullable().optional(),
        aspectRatio: z.string().nullable().optional(),
        resolution: z.string().nullable().optional(),
        duration: z.string().nullable().optional(),
        outputCount: z.number().int().min(1).optional(),
        requireConfirmation: z.boolean().optional()
      }
    },
    async (args) => callApi("/flow/generate", { method: "POST", body: args, requireAuth: true })
  );

  server.registerTool(
    "flow_generation_status",
    {
      description: "Retrieve the status of an existing FlowPilot generation job.",
      inputSchema: {
        jobId: z.string().min(1)
      },
      annotations: { readOnlyHint: true }
    },
    async ({ jobId }) => callApi(`/flow/generate/${encodeURIComponent(jobId)}`, { requireAuth: true })
  );

  server.registerTool(
    "flow_cancel_generation",
    {
      description: "Cancel a pending FlowPilot generation job before submission.",
      inputSchema: {
        jobId: z.string().min(1)
      }
    },
    async ({ jobId }) => callApi(`/flow/generate/${encodeURIComponent(jobId)}/cancel`, { method: "POST", requireAuth: true })
  );

  return { server, baseUrl };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { server } = createFlowPilotMcpServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("FlowPilot MCP server connected via STDIO.");

    const shutdown = async () => {
      await server.close().catch(() => {});
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } catch (err) {
    console.error(`FlowPilot MCP startup error: ${err?.message || "unknown error"}`);
    process.exit(1);
  }
}
