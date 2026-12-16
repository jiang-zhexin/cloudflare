import { Hono, type Context } from "hono";
import { cache } from "hono/cache";

import {
  extensionForMimeType,
  INLINE_SAFE_IMAGE_MIME_TYPES,
  sanitizeMediaFilename,
} from "./media.ts";

const SIGNED_FILE_RE = /^([0-9a-f]{32})(?:\.[a-z0-9]{1,10})?$/;
const SIGNED_IMAGE_FILE_RE = /^([0-9a-f]{32})\.(?:png|jpe?g|gif|webp)$/;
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
  const url = new URL(c.req.url);
  return `${url.origin}${url.pathname}`;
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
  );
