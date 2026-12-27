import { bindings, defineConfig, defineWorker, exports } from "cf/config";

import { worker as AuthWorker } from "../auth/cloudflare.config.ts";
import { worker as CodemodeSandboxWorker } from "../codemode-sandbox/cloudflare.config.ts";
import { worker as McpWorker } from "../mcp/cloudflare.config.ts";
import { worker as UnkernelSandboxWorker } from "../unkernel-sandbox/cloudflare.config.ts";
import * as entrypoint from "./src/index" with { type: "cf-worker" };

export const worker = defineWorker({
  name: "pi-durable",
  compatibilityDate: "2026-12-22",
  entrypoint: entrypoint,
  workersDev: false,
  observability: {
    enabled: true,
    redactQueryString: true,
    traces: {
      enabled: true,
    },
  },
  cache: {
    enabled: true,
  },
  assets: {
    htmlHandling: "drop-trailing-slash",
  },
  exports: {
    // Deleting Session permanently removes all projects' old conversation data and settings.
    Session: exports.durableObject({ state: "deleted" }),
    ProjectSession: exports.durableObject({ storage: "sqlite" }),
    EnvRelay: exports.durableObject({ storage: "sqlite" }),
  },
});

export default defineConfig(({ mode }) => {
  const dev = mode === "development";
  return {
    worker: {
      ...worker,
      env: {
        AUTH_ORIGIN: bindings.text(dev ? "http://localhost:8787" : "https://auth.zhexin.org"),
        PI_ORIGIN: bindings.text(dev ? "http://localhost:8790" : "https://pi.zhexin.org"),
        MCP_ORIGIN: bindings.text(dev ? "http://localhost:8791" : "https://mcp.zhexin.org"),
        AUTH: bindings.worker({ worker: AuthWorker, exportName: "AuthService" }),
        CODEMODE_SANDBOX: bindings.durableObject({
          exportName: "CodemodeSandbox",
          worker: CodemodeSandboxWorker,
        }),
        MCP: bindings.worker({ worker: McpWorker }),
        UNKERNEL_SANDBOX: bindings.durableObject({
          exportName: "UnkernelSandbox",
          worker: UnkernelSandboxWorker,
        }),
        SESSIONS: bindings.durableObject({ exportName: "ProjectSession" as const, worker }),
        ENV_RELAYS: bindings.durableObject({ exportName: "EnvRelay" as const, worker }),
        AI: bindings.ai({ dev: { remote: true } }),
        ASSETS: bindings.assets(),
        DB: bindings.d1({ name: "pi-durable", id: "bb2cb5c7-6330-49c9-bce7-06b3b0cb46c0" }),
        GATEWAY: bindings.vpcNetwork({
          networkId: "cf1:network",
          dev: { remote: true },
        }),
      },
    },
  };
});
