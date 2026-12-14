import { defineConfig, defineWorker } from "cf/config";

import * as entrypoint from "./src/index" with { type: "cf-worker" };

export const worker = defineWorker({
  name: "mcp",
  compatibilityDate: "2026-12-01",
  compatibilityFlags: ["fetch_redirect_error"],
  entrypoint,
  workersDev: false,
});

export default defineConfig({ worker });
