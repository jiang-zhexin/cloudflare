import { bindings, defineConfig, defineWorker, exports } from "cf/config";

import * as entrypoint from "./src/index" with { type: "cf-worker" };

export const worker = defineWorker({
  name: "unkernel-sandbox",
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
    UnkernelSandbox: exports.durableObject({ storage: "sqlite" }),
  },
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      ASSETS: bindings.assets(),
      GATEWAY: bindings.vpcNetwork({
        networkId: "cf1:network",
        dev: { remote: true },
      }),
    },
  },
});
