import { bindings, defineConfig, defineWorker } from "cf/config";

import * as entrypoint from "./src/workers" with { type: "cf-worker" };

export const worker = defineWorker({
  name: "auth",
  compatibilityDate: "2026-12-01",
  entrypoint: entrypoint,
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
      BETTER_AUTH_SECRET: bindings.secret(),
      BETTER_AUTH_URL: bindings.secret(),
      GITHUB_CLIENT_ID: bindings.secret(),
      GITHUB_CLIENT_SECRET: bindings.secret(),
      DB: bindings.d1({
        name: "auth",
        id: "637c0a66-ffbd-47c0-94c1-4b67333f798c",
      }),
    },
  },
});
