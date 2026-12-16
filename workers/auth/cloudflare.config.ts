import { bindings, defineConfig, defineWorker } from "cf/config";

import * as entrypoint from "./src/index" with { type: "cf-worker" };

export const worker = defineWorker({
  name: "auth",
  compatibilityDate: "2026-12-01",
  compatibilityFlags: ["global_fetch_strictly_public"],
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

export default defineConfig(({ mode }) => {
  const dev = mode === "development";
  return {
    worker: {
      ...worker,
      env: {
        AUTH_ORIGIN: bindings.text(dev ? "http://localhost:8787" : "https://auth.zhexin.org"),
        PI_ORIGIN: bindings.text(dev ? "http://localhost:8790" : "https://pi.zhexin.org"),
        MCP_ORIGIN: bindings.text(dev ? "http://localhost:8791" : "https://mcp.zhexin.org"),
        COOKIE_DOMAIN: bindings.text(".zhexin.org"),
        BETTER_AUTH_SECRET: bindings.secret(),
        GITHUB_CLIENT_ID: bindings.secret(),
        GITHUB_CLIENT_SECRET: bindings.secret(),
        DB: bindings.d1({
          name: "auth",
          id: "637c0a66-ffbd-47c0-94c1-4b67333f798c",
        }),

        OAUTH_CONSENT_SECRET: bindings.secret(),
        OAUTH_KV: bindings.kv(),
        BGM_CLIENT_ID: bindings.secret(),
        BGM_CLIENT_SECRET: bindings.secret(),
      },
    },
  };
});
