import { defineConfig, defineWorker, exports } from "cf/config";

import * as entrypoint from "./src/index" with { type: "cf-worker" };

export const worker = defineWorker({
  name: "codemode-sandbox",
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
  exports: {
    CodemodeSandbox: exports.durableObject({ storage: "sqlite" }),
  },
});

export default defineConfig({
  worker,
});
