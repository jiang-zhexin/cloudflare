import { afterAll, expect, test, vi } from "vitest";

import { buildSharedFileStoredName, sanitizeShareFilename } from "@/server/media/core.ts";
import { mediaApp } from "@/server/media/route.ts";

vi.mock("cloudflare:workers", () => ({ env: {} }));
const match = vi.hoisted(() => {
  const match = vi.fn(async (_key: Request | string) => undefined);
  vi.stubGlobal("caches", { open: async () => ({ match }) });
  return match;
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const token = "a".repeat(32);

test("queued image responses are never cached and a withdrawal is immediately visible", async () => {
  const getInboxImage = vi
    .fn()
    .mockResolvedValueOnce({ mimeType: "image/png", bytes: new Uint8Array([1, 2]) })
    .mockResolvedValue(null);
  const env = { SESSIONS: { getByName: () => ({ getInboxImage }) } };
  const url = `/p/i/1/2/0/${token}.png`;
  const res = await mediaApp.request(url, {}, env);
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(getInboxImage).toHaveBeenCalledWith(1, 2, 0, token);
  expect((await mediaApp.request(url, {}, env)).status).toBe(404);
});

test("published media bypasses cache keys from the old namespace", async () => {
  const path = `/p/e/1/0/${token}.png`;
  const res = await mediaApp.request(
    path,
    {},
    {
      PI_ORIGIN: "https://pi.test",
      SESSIONS: { getByName: () => ({ getEntryImage: async () => null }) },
    },
  );
  expect(res.status).toBe(404);
  const key = match.mock.calls.at(-1)?.[0];
  expect(decodeURIComponent(typeof key === "string" ? key : (key?.url ?? ""))).toContain(
    `https://pi.test/.project-session${path}`,
  );
});

test("shared file names preserve Unicode and extensions within the filesystem byte budget", async () => {
  const name = sanitizeShareFilename("a".repeat(159) + "😀".repeat(30) + ".html")!;
  expect(name).toMatch(/😀\.html$/u);
  const hash = "b".repeat(16);
  expect(
    new TextEncoder().encode(buildSharedFileStoredName(hash, name)).length,
  ).toBeLessThanOrEqual(255);
  const getSharedEnvFile = vi
    .fn()
    .mockResolvedValue({ ok: true, filename: name, mimeType: "text/html", size: 4, body: null });
  const res = await mediaApp.request(
    `/p/f/sandbox/${hash}/${token}/${encodeURIComponent(name)}`,
    { method: "HEAD" },
    { SESSIONS: { getByName: () => ({ getSharedEnvFile }) } },
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Disposition")).toContain(
    `filename*=UTF-8''${encodeURIComponent(name)}`,
  );
  expect(res.headers.get("Content-Security-Policy")).toBe("sandbox");
  expect(res.headers.get("Content-Length")).toBe("4");
  expect(res.body).toBeNull();
});
