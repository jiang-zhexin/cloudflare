import { bindings, defineConfig, defineWorker, exports } from "cf/config";

import { worker as AuthWorker } from "../auth/cloudflare.config.ts";
import { worker as CodemodeSandboxWorker } from "../codemode-sandbox/cloudflare.config.ts";
import { worker as McpWorker } from "../mcp/cloudflare.config.ts";
import { worker as UnkernelSandboxWorker } from "../unkernel-sandbox/cloudflare.config.ts";
import * as entrypoint from "./src/index" with { type: "cf-worker" };

export const worker = defineWorker({
  name: "pi-durable",
  compatibilityDate: "2026-12-01",
  compatibilityFlags: ["fetch_redirect_error"],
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
    Session: exports.durableObject({ storage: "sqlite" }),
    EnvRelay: exports.durableObject({ storage: "sqlite" }),
  },
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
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
      SESSIONS: bindings.durableObject({ exportName: "Session" as const, worker }),
      ENV_RELAYS: bindings.durableObject({ exportName: "EnvRelay" as const, worker }),
      DB: bindings.d1({ name: "pi-durable", id: "bb2cb5c7-6330-49c9-bce7-06b3b0cb46c0" }),
    },
  },
});
