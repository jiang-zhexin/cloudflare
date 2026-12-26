import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
  mcpNamespace,
  validateMcpServerConfig,
  type McpServerConfigResult,
} from "@earendil-works/pi-mcp";

import { readDiscoveryFile } from "@/server/agent/remote-context.ts";

export type EnvServer = Exclude<McpServerConfigResult, { kind: "invalid" }>;

// Machine files follow Pi Roam's plugins/mcp/file-config.ts, without its separate sign-in store.
// Never expand variables in the Worker. A same-name env reference means inherit from the daemon.
function unsupported(server: EnvServer): string | undefined {
  const field = ["auth", "oauth", "headers", "runOn", "shared"].find((key) =>
    Object.hasOwn(server.config, key),
  );
  if (field) return `unsupported field: ${field}`;
  if (server.kind === "http") {
    const url = new URL(server.config.url);
    if (url.username || url.password) return "URL credentials are unsupported";
    if (server.config.url.includes("${")) return "unsupported URL interpolation";
  } else {
    const { command, args = [], cwd = "", env = {} } = server.config;
    if ([command, ...args, cwd].some((word) => word.includes("${")))
      return "unsupported command interpolation";
    for (const [name, value] of Object.entries(env)) {
      if (value.includes("${") && value !== `\${${name}}`)
        return "unsupported environment interpolation";
    }
  }
  return undefined;
}

export function parseEnvMcp(text: string): Map<string, EnvServer> {
  const servers = new Map<string, EnvServer>();
  if (!text.trim()) return servers;
  const raw: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid mcp.json");
  if (!("mcpServers" in raw)) return servers;
  const entries = raw.mcpServers;
  if (!entries || typeof entries !== "object" || Array.isArray(entries))
    throw new Error("Invalid mcpServers");
  const names = new Set<string>();
  // pi-mcp maps '-' and '_' to the same identifier. Resolve conflicts independently of JSON order.
  for (const name of Object.keys(entries).sort()) {
    const server = validateMcpServerConfig(name, Reflect.get(entries, name));
    if (server.kind === "invalid") {
      // Validator messages can quote secrets such as OAuth URLs.
      console.warn("Skipping invalid machine MCP entry");
      continue;
    }
    if (server.config.enabled === false) continue;
    const normalized = mcpNamespace(name);
    const reason = names.has(normalized) ? "duplicate namespace" : unsupported(server);
    if (reason) {
      console.warn("Skipping machine MCP server", name, reason);
      continue;
    }
    names.add(normalized);
    servers.set(name, server);
  }
  return servers;
}

export async function readEnvMcp(env: ExecutionEnv, context: Context) {
  // RemoteExecutionEnv expands ~/ on the host. Never discover commands from the working tree.
  const text = await readDiscoveryFile({ env, context }, "~/.config/pi/mcp.json");
  return parseEnvMcp(text ?? "");
}
