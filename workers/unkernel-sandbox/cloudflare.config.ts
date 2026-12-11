import { createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import { bindings, defineConfig, defineWorker, exports } from "cf/config";

import * as entrypoint from "./src/index" with { type: "cf-worker" };

const DISTRO_URL =
  "https://github.com/pithings/unkernel/releases/download/v0.3.0-261211-8c60aa6/alpine.erofs";
const DISTRO_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "public/alpine.erofs");

if (!existsSync(DISTRO_PATH)) {
  const response = await fetch(DISTRO_URL, { redirect: "follow" });
  if (!response.ok || response.body === null) {
    throw new Error(`Failed to download ${DISTRO_URL}: ${response.status} ${response.statusText}`);
  }
  await mkdir(dirname(DISTRO_PATH), { recursive: true });
  const tempPath = `${DISTRO_PATH}.tmp-${process.pid}`;
  try {
    await pipeline(response.body, createWriteStream(tempPath));
    await rename(tempPath, DISTRO_PATH);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export const worker = defineWorker({
  name: "unkernel-sandbox",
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
  exports: {
    UnkernelSandbox: exports.durableObject({ storage: "sqlite" }),
  },
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      ASSETS: bindings.assets(),
    },
  },
});
