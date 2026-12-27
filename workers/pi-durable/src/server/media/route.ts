import { Hono } from "hono";
import { cache } from "hono/cache";

import {
  extensionForMimeType,
  grantIdForEnvSlug,
  INLINE_SAFE_IMAGE_MIME_TYPES,
  isValidShareFilename,
  sanitizeMediaFilename,
} from "./core.ts";

const SIGNED_FILE_RE = /^([0-9a-f]{32})(?:\.[a-z0-9]{1,10})?$/;
const SIGNED_IMAGE_FILE_RE = /^([0-9a-f]{32})\.(?:png|jpe?g|gif|webp)$/;
const SHARE_HASH_RE = /^[0-9a-f]{16}$/;
const SHARE_TOKEN_RE = /^[0-9a-f]{32}$/;
const ENTRY_CACHE_CONTROL = "public, max-age=31536000, immutable";

type MediaEnv = { Bindings: Env };

function buildAttachmentDisposition(mimeType: string, filename?: string): string {
  const resolved = sanitizeMediaFilename(filename) ?? `download.${extensionForMimeType(mimeType)}`;
  const asciiFallback = resolved.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_");
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(resolved)}`;
}

// Never reuse responses signed by the deleted Session namespace, even for identical paths.
const cachePublishedMedia = cache({
  cacheName: "pi-media",
  cacheControl: ENTRY_CACHE_CONTROL,
  keyGenerator: (c) => `${c.env.PI_ORIGIN}/.project-session${new URL(c.req.url).pathname}`,
});

function mediaHeaders(mimeType: string, filename?: string) {
  const normalized = (mimeType.split(";")[0] ?? "").trim().toLowerCase();
  const headers = new Headers({
    "Content-Type": mimeType,
    "Cache-Control": ENTRY_CACHE_CONTROL,
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-site",
  });
  if (!INLINE_SAFE_IMAGE_MIME_TYPES.has(normalized)) {
    headers.set("Content-Disposition", buildAttachmentDisposition(mimeType, filename));
    headers.set("Content-Security-Policy", "sandbox");
  }
  return headers;
}

export const mediaApp = new Hono<MediaEnv>()
  .get("/:projectId/e/:entryId/:index/:file", cachePublishedMedia, async (c) => {
    const projectId = c.req.param("projectId");
    const entryId = Number(c.req.param("entryId"));
    const index = Number(c.req.param("index"));
    const token = SIGNED_FILE_RE.exec(c.req.param("file"))?.[1];
    if (
      !projectId ||
      !Number.isSafeInteger(entryId) ||
      entryId <= 0 ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      !token
    )
      return c.text("Not Found", 404, { "Cache-Control": "no-store" });
    const media = await c.env.SESSIONS.getByName(projectId).getEntryImage(entryId, index, token);
    if (!media) return c.text("Not Found", 404, { "Cache-Control": "no-store" });
    return new Response(new Uint8Array(media.bytes), { headers: mediaHeaders(media.mimeType) });
  })
  // Queued inputs can be withdrawn: always check the current submission, even on HEAD.
  .get("/:projectId/i/:conversationId/:submissionId/:index/:file", async (c) => {
    const projectId = c.req.param("projectId");
    const conversationId = Number(c.req.param("conversationId"));
    const submissionId = Number(c.req.param("submissionId"));
    const index = Number(c.req.param("index"));
    const token = SIGNED_IMAGE_FILE_RE.exec(c.req.param("file"))?.[1];
    if (
      !projectId ||
      !Number.isSafeInteger(conversationId) ||
      conversationId <= 0 ||
      !Number.isSafeInteger(submissionId) ||
      submissionId <= 0 ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      !token
    )
      return c.text("Not Found", 404, { "Cache-Control": "no-store" });
    const media = await c.env.SESSIONS.getByName(projectId).getInboxImage(
      conversationId,
      submissionId,
      index,
      token,
    );
    if (!media) return c.text("Not Found", 404, { "Cache-Control": "no-store" });
    const headers = mediaHeaders(media.mimeType);
    headers.set("Cache-Control", "no-store");
    return new Response(new Uint8Array(media.bytes), { headers });
  })
  .get("/:projectId/f/:envSlug/:hash/:token/:filename", cachePublishedMedia, async (c) => {
    const projectId = c.req.param("projectId");
    const grantId = grantIdForEnvSlug(c.req.param("envSlug"));
    const hash = c.req.param("hash");
    const token = c.req.param("token");
    const filename = c.req.param("filename");
    if (
      !projectId ||
      grantId === null ||
      !SHARE_HASH_RE.test(hash) ||
      !SHARE_TOKEN_RE.test(token) ||
      !isValidShareFilename(filename)
    )
      return c.text("Not Found", 404, { "Cache-Control": "no-store" });
    const headOnly = c.req.method === "HEAD";
    const result = await c.env.SESSIONS.getByName(projectId).getSharedEnvFile(
      projectId,
      grantId,
      hash,
      token,
      filename,
      headOnly,
    );
    if (!result.ok) {
      const message = { 404: "Not Found", 503: "Service Unavailable", 504: "Gateway Timeout" }[
        result.status
      ];
      return c.text(message, result.status, { "Cache-Control": "no-store" });
    }
    const headers = mediaHeaders(result.mimeType, result.filename);
    headers.set("Content-Length", String(result.size));
    headers.set("ETag", `"${hash}"`);
    return new Response(headOnly ? null : result.body, { headers });
  });
