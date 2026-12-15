import { bindings, defineConfig, defineWorker } from "cf/config";

import { worker as AuthWorker } from "../auth/cloudflare.config.ts";
import * as entrypoint from "./src/index" with { type: "cf-worker" };

export const worker = defineWorker({
  name: "mcp",
  compatibilityDate: "2026-12-01",
  compatibilityFlags: ["fetch_redirect_error", "global_fetch_strictly_public"],
  entrypoint,
  workersDev: false,
  observability: {
    enabled: true,
    redactQueryString: true,
    traces: {
      enabled: true,
    },
  },
  assets: {
    htmlHandling: "drop-trailing-slash",
  },
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      OAUTH: bindings.worker({ worker: AuthWorker, exportName: "OAuthService" }),
    },
  },
});
