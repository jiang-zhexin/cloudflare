import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";

import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

import { MAX_ENV_UPLOAD_BYTES, type AttachmentRef } from "@/shared/protocol.ts";

import { signAttachment } from "./attachments.ts";
import { WINDOWS_RESERVED_FILENAME_RE, SHARED_FILE_STREAM_CHUNK_BYTES } from "./core.ts";

// Match the existing remote file stream chunk and timeout budgets.
const ENV_UPLOAD_TIMEOUT_MS = 5 * 60_000;
// ext4 NAME_MAX in UTF-8 bytes.
const ENV_UPLOAD_MAX_FILENAME_BYTES = 255;
const UTF8_ENCODER = new TextEncoder();

export interface UploadEnvFileOptions {
  projectId: string;
  filename: string;
  envGrantId: string;
  contentLength?: number;
}
type Outcome =
  | { ok: true; attachment: AttachmentRef }
  | { ok: false; status: 400 | 409 | 413 | 502 | 503; error: string };

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(value) <= maxBytes) return value;
  let result = "";
  let bytes = 0;
  for (const ch of value) {
    const chBytes = utf8ByteLength(ch);
    if (bytes + chBytes > maxBytes) break;
    result += ch;
    bytes += chBytes;
  }
  return result;
}

function splitFilenameParts(name: string): { readonly stem: string; readonly ext: string } {
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    return { stem: name.slice(0, dot), ext: name.slice(dot) };
  }
  return { stem: name, ext: "" };
}

function formatUploadFilename(stem: string, ext: string): string {
  const tailBytes = utf8ByteLength(ext);
  const maxStemBytes = Math.max(1, ENV_UPLOAD_MAX_FILENAME_BYTES - tailBytes);
  const clampedStem = truncateUtf8(stem, maxStemBytes) || "file";
  if (utf8ByteLength(clampedStem) + tailBytes <= ENV_UPLOAD_MAX_FILENAME_BYTES) {
    return `${clampedStem}${ext}`;
  }
  const maxExtBytes = Math.max(0, ENV_UPLOAD_MAX_FILENAME_BYTES - utf8ByteLength(clampedStem));
  return `${clampedStem}${truncateUtf8(ext, maxExtBytes)}`;
}

function sanitizeUploadFilename(raw: string, isWindows: boolean): string | null {
  const stripped = raw.replace(/\p{Cc}/gu, "").trim();
  if (!stripped || stripped === "." || stripped === ".." || /[\\/]/.test(stripped)) {
    return null;
  }
  let name = stripped;
  if (isWindows) {
    name = name.replace(/[<>:"|?*]/g, "_").replace(/[. ]+$/, "");
    if (!name || name === "." || name === "..") {
      return null;
    }
    const { stem, ext } = splitFilenameParts(name);
    if (WINDOWS_RESERVED_FILENAME_RE.test(stem)) {
      name = `_${stem}${ext}`;
    }
  }
  const { stem, ext } = splitFilenameParts(name);
  return formatUploadFilename(stem, ext);
}

type Target = { env: ExecutionEnv; remoteInfo: { home: string; os: string; separator: string } };
export async function uploadAttachment(
  resolve: (grantId: string, ctx: Context) => Promise<Target>,
  key: CryptoKey,
  options: UploadEnvFileOptions,
  body: ReadableStream<Uint8Array>,
): Promise<Outcome> {
  const { projectId, envGrantId: grantId, contentLength } = options;
  const context = withAbortSignal(AbortSignal.timeout(ENV_UPLOAD_TIMEOUT_MS), BACKGROUND_CONTEXT);
  let resolved;
  try {
    resolved = await resolve(grantId, context);
  } catch (error) {
    await body.cancel().catch(() => undefined);
    const message = error instanceof Error ? error.message : "无法连接执行环境";
    return { ok: false, status: message.includes("撤销") ? 409 : 503, error: message };
  }
  const { env, remoteInfo } = resolved;
  const windows = remoteInfo.os === "windows" || remoteInfo.separator === "\\";
  const filename = sanitizeUploadFilename(options.filename, windows);
  if (!filename || !remoteInfo.home) {
    await body.cancel().catch(() => undefined);
    return { ok: false, status: 400, error: "文件名或执行环境主目录无效。" };
  }
  // An attachment belongs to the project, not to the current cwd or branch.
  const paths = windows ? win32 : posix;
  const folder = paths.join(remoteInfo.home, ".pi", "uploads", projectId, crypto.randomUUID());
  const path = paths.join(folder, filename);
  const made = await env.createDir(folder, { recursive: true }, context);
  const opened = made.ok ? await env.writeFile(path, new Uint8Array(), context) : made;
  if (!opened.ok) {
    await body.cancel().catch(() => undefined);
    return { ok: false, status: 502, error: opened.error.message };
  }
  const hash = createHash("sha256");
  const cleanupPartial = async () => {
    const cleanupContext = withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT);
    await env
      .remove(folder, { force: true, recursive: true }, cleanupContext)
      .catch(() => undefined);
  };

  const reader = body.getReader();
  let totalBytes = 0;
  let buffered: Uint8Array[] = [];
  let bufferedBytes = 0;

  const flushBuffered = async () => {
    if (bufferedBytes === 0) return;
    let payload: Uint8Array;
    if (buffered.length === 1 && buffered[0] !== undefined) {
      payload = buffered[0];
    } else {
      payload = new Uint8Array(bufferedBytes);
      let offset = 0;
      for (const part of buffered) {
        payload.set(part, offset);
        offset += part.byteLength;
      }
    }
    buffered = [];
    bufferedBytes = 0;
    const appended = await env.appendFile(path, payload, context);
    if (!appended.ok) {
      throw new Error(appended.error.message || "写入文件内容失败。");
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      hash.update(value);
      if (totalBytes > MAX_ENV_UPLOAD_BYTES) {
        await reader.cancel().catch(() => undefined);
        await cleanupPartial();
        return { ok: false, status: 413, error: "文件大小超过 100 MiB 限制。" };
      }

      buffered.push(value);
      bufferedBytes += value.byteLength;
      if (bufferedBytes >= SHARED_FILE_STREAM_CHUNK_BYTES) {
        await flushBuffered();
      }
    }

    if (contentLength !== undefined && totalBytes !== contentLength) {
      await cleanupPartial();
      return { ok: false, status: 400, error: "文件上传未完整接收，请重试。" };
    }

    await flushBuffered();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    await cleanupPartial();
    return {
      ok: false,
      status: 502,
      error: error instanceof Error ? error.message : "上传文件到执行环境失败。",
    };
  } finally {
    reader.releaseLock();
  }

  const metadata = {
    kind: "upload" as const,
    grantId,
    filename,
    path,
    size: totalBytes,
    digest: hash.digest("hex"),
  };
  return { ok: true, attachment: { ...metadata, token: await signAttachment(key, metadata) } };
}
