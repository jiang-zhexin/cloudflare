import { Hono, type Context } from "hono";
import { cache } from "hono/cache";

import {
  extensionForMimeType,
  grantIdForEnvSlug,
  INLINE_SAFE_IMAGE_MIME_TYPES,
  isValidShareFilename,
  sanitizeMediaFilename,
} from "./media.ts";

const SIGNED_FILE_RE = /^([0-9a-f]{32})(?:\.[a-z0-9]{1,10})?$/;
const SIGNED_IMAGE_FILE_RE = /^([0-9a-f]{32})\.(?:png|jpe?g|gif|webp)$/;
const SHARE_HASH_RE = /^[0-9a-f]{16}$/;
const SHARE_TOKEN_RE = /^[0-9a-f]{32}$/;
const ENTRY_CACHE_CONTROL = "public, max-age=31536000, immutable";
const INBOX_CACHE_CONTROL = "public, max-age=300";

type MediaEnv = {
  Bindings: Env;
};

function parseSignedToken(file: string, pattern = SIGNED_FILE_RE): string | null {
  const match = pattern.exec(file);
  return match?.[1] ?? null;
}

function buildAttachmentDisposition(mimeType: string, filename?: string): string {
  const clean = sanitizeMediaFilename(filename);
  const resolved = clean ?? `download.${extensionForMimeType(mimeType)}`;
  const asciiFallback = resolved.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_");
  const encoded = encodeURIComponent(resolved);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function normalizeMediaCacheKey(c: Context): string {
  return `${c.env.PI_ORIGIN}${new URL(c.req.url).pathname}`;
}

export const mediaApp = new Hono<MediaEnv>()
  .get(
    "/:projectId/e/:entryId/:index/:file",
    cache({
      cacheName: "pi-media",
      cacheControl: ENTRY_CACHE_CONTROL,
      keyGenerator: normalizeMediaCacheKey,
    }),
    async (c) => {
      const projectId = c.req.param("projectId");
      const entryId = Number(c.req.param("entryId"));
      const index = Number(c.req.param("index"));
      const token = parseSignedToken(c.req.param("file"));

      if (
        projectId.length === 0 ||
        projectId.length > 128 ||
        !Number.isSafeInteger(entryId) ||
        entryId <= 0 ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        token === null
      ) {
        return c.text("Not Found", 404, { "Cache-Control": "no-store" });
      }

      const media = await c.env.SESSIONS.getByName(projectId).getEntryImage(entryId, index, token);
      if (media === null) {
        return c.text("Not Found", 404, { "Cache-Control": "no-store" });
      }

      const normalizedMime = (media.mimeType.split(";")[0] ?? "").trim().toLowerCase();
      const isSafeInlineImage = INLINE_SAFE_IMAGE_MIME_TYPES.has(normalizedMime);

      return new Response(new Uint8Array(media.bytes), {
        status: 200,
        headers: {
          "Content-Type": media.mimeType,
          ...(c.req.method === "HEAD" ? { "Cache-Control": ENTRY_CACHE_CONTROL } : {}),
          ...(isSafeInlineImage
            ? {}
            : {
                "Content-Disposition": buildAttachmentDisposition(media.mimeType, media.filename),
                "Content-Security-Policy": "sandbox",
              }),
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-site",
        },
      });
    },
  )
  .get(
    "/:projectId/i/:conversationId/:submissionId/:index/:file",
    cache({
      cacheName: "pi-media",
      cacheControl: INBOX_CACHE_CONTROL,
      keyGenerator: normalizeMediaCacheKey,
    }),
    async (c) => {
      const projectId = c.req.param("projectId");
      const conversationId = Number(c.req.param("conversationId"));
      const submissionId = Number(c.req.param("submissionId"));
      const index = Number(c.req.param("index"));
      const token = parseSignedToken(c.req.param("file"), SIGNED_IMAGE_FILE_RE);

      if (
        projectId.length === 0 ||
        projectId.length > 128 ||
        !Number.isSafeInteger(conversationId) ||
        conversationId <= 0 ||
        !Number.isSafeInteger(submissionId) ||
        submissionId <= 0 ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        token === null
      ) {
        return c.text("Not Found", 404, { "Cache-Control": "no-store" });
      }

      const media = await c.env.SESSIONS.getByName(projectId).getInboxImage(
        conversationId,
        submissionId,
        index,
        token,
      );
      if (media === null) {
        return c.text("Not Found", 404, { "Cache-Control": "no-store" });
      }

      return new Response(new Uint8Array(media.bytes), {
        status: 200,
        headers: {
          "Content-Type": media.mimeType,
          ...(c.req.method === "HEAD" ? { "Cache-Control": INBOX_CACHE_CONTROL } : {}),
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-site",
        },
      });
    },
  )
  .get(
    "/:projectId/f/:envSlug/:hash/:token/:filename",
    cache({
      cacheName: "pi-media",
      cacheControl: ENTRY_CACHE_CONTROL,
      keyGenerator: normalizeMediaCacheKey,
    }),
    async (c) => {
      const projectId = c.req.param("projectId");
      const grantId = grantIdForEnvSlug(c.req.param("envSlug"));
      const hash = c.req.param("hash");
      const token = c.req.param("token");
      const filename = c.req.param("filename");

      if (
        projectId.length === 0 ||
        projectId.length > 128 ||
        grantId === null ||
        !SHARE_HASH_RE.test(hash) ||
        !SHARE_TOKEN_RE.test(token) ||
        !isValidShareFilename(filename)
      ) {
        return c.text("Not Found", 404, { "Cache-Control": "no-store" });
      }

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
        if (result.status === 404) {
          return c.text("Not Found", 404, { "Cache-Control": "no-store" });
        }
        if (result.status === 504) {
          return c.text("Gateway Timeout", 504, { "Cache-Control": "no-store" });
        }
        return c.text("Service Unavailable", 503, { "Cache-Control": "no-store" });
      }

      const normalizedMime = (result.mimeType.split(";")[0] ?? "").trim().toLowerCase();
      const isSafeInlineImage = INLINE_SAFE_IMAGE_MIME_TYPES.has(normalizedMime);

      return new Response(headOnly ? null : result.body, {
        status: 200,
        headers: {
          "Content-Type": result.mimeType,
          "Content-Length": String(result.size),
          ETag: `"${hash}"`,
          ...(headOnly ? { "Cache-Control": ENTRY_CACHE_CONTROL } : {}),
          ...(isSafeInlineImage
            ? {}
            : {
                "Content-Disposition": buildAttachmentDisposition(result.mimeType, result.filename),
                "Content-Security-Policy": "sandbox",
              }),
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-site",
        },
      });
    },
  );
