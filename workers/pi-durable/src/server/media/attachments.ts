import { createHash } from "node:crypto";

import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import type { ImageContent, Model, Api } from "@earendil-works/pi-ai";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { imageLimits, type ImageProcessor } from "@earendil-works/pi-durable/tools";

import {
  MAX_PROMPT_CHARACTERS,
  MAX_PROMPT_IMAGES_TOTAL_BASE64_CHARACTERS,
  type AttachmentRef,
} from "@/shared/protocol.ts";

import { timingSafeEqualHex } from "../env/crypto.ts";
import {
  signMediaToken,
  SHARED_FILE_OPEN_TIMEOUT_MS,
  SHARED_FILE_STREAM_CHUNK_BYTES,
} from "./core.ts";

type Unsigned =
  | Omit<Extract<AttachmentRef, { kind: "upload" }>, "token">
  | Omit<Extract<AttachmentRef, { kind: "file" }>, "token">;

// Domain-separated from download tokens. Never open a path supplied by a client without verification.
export function signAttachment(key: CryptoKey, ref: Unsigned) {
  const { kind, grantId, path, filename } = ref;
  const version = ref.kind === "upload" ? [ref.size, ref.digest] : null;
  return signMediaToken(
    key,
    "attachment:" + JSON.stringify([kind, grantId, path, filename, version]),
  );
}

export async function fileReference(
  key: CryptoKey,
  grantId: string,
  path: string,
  filename: string,
): Promise<AttachmentRef> {
  const ref = { kind: "file" as const, grantId, path, filename };
  return { ...ref, token: await signAttachment(key, ref) };
}

// Roam plugins/files/file-expansion.ts: bound a single decoded input's source buffer.
const IMAGE_READ_BYTES = 20 * 1024 * 1024;

function imageType(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // PNG, JPEG, GIF87a/89a, RIFF WebP signatures, independent of user-supplied names and Content-Type.
  if (bytes.length >= 8 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a)
    return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (
    bytes.length >= 6 &&
    view.getUint32(0) === 0x47494638 &&
    (bytes[4] === 55 || bytes[4] === 57) &&
    bytes[5] === 97
  )
    return "image/gif";
  if (bytes.length >= 12 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250)
    return "image/webp";
}

export async function expandAttachments(
  refs: AttachmentRef[],
  key: CryptoKey,
  model: Model<Api> | undefined,
  processor: ImageProcessor,
  resolve: (grantId: string, ctx: Context) => Promise<ExecutionEnv>,
) {
  const images: ImageContent[] = [];
  const imageAttachmentIndices: number[] = [];
  let remaining = MAX_PROMPT_IMAGES_TOTAL_BASE64_CHARACTERS;
  let textBudget = MAX_PROMPT_CHARACTERS;
  const files = [];
  const ctx = withAbortSignal(AbortSignal.timeout(SHARED_FILE_OPEN_TIMEOUT_MS), BACKGROUND_CONTEXT);
  const sources = new Map<string, ExecutionEnv>();
  for (const [index, ref] of refs.entries()) {
    if (!timingSafeEqualHex(ref.token, await signAttachment(key, ref)))
      throw new Error("附件引用无效，请重新上传。");
    const { grantId, filename, path } = ref;
    const env = sources.get(grantId) ?? (await resolve(grantId, ctx));
    sources.set(grantId, env);
    const opened = await env.openBinaryReader(path, { noFollow: true }, ctx);
    if (!opened.ok) throw new Error(`无法读取附件「${filename}」，请检查原环境或重新选择。`);
    const reader = opened.value;
    try {
      const info = await reader.info(ctx);
      if (
        !info.ok ||
        info.value.kind !== "file" ||
        (ref.kind === "upload" && info.value.size !== ref.size)
      )
        throw new Error(`附件「${filename}」已变更，请重新选择。`);
      const size = info.value.size;
      const file: {
        grantId: string;
        filename: string;
        path: string;
        size: number;
        text?: string;
        image?: number;
      } = { grantId, filename, path, size };
      files.push(file);
      // Larger files remain accessible by path. Do not buffer an entire upload just to detect its type.
      if (size === 0 || size > IMAGE_READ_BYTES) continue;
      const head = await reader.read(0, Math.min(size, 12), ctx);
      if (!head.ok) throw new Error(head.error.message);
      const mime = imageType(head.value);
      if (mime ? !model?.input.includes("image") : size > textBudget) continue;
      // Keep remote RPC frames bounded even when the image needs the full source.
      const bytes = new Uint8Array(size);
      bytes.set(head.value);
      for (let offset = head.value.length; offset < size;) {
        const result = await reader.read(
          offset,
          Math.min(size - offset, SHARED_FILE_STREAM_CHUNK_BYTES),
          ctx,
        );
        if (!result.ok) throw new Error(result.error.message);
        if (!result.value.length) throw new Error(`附件「${filename}」读取不完整，请重试。`);
        bytes.set(result.value, offset);
        offset += result.value.length;
      }
      if (ref.kind === "upload" && createHash("sha256").update(bytes).digest("hex") !== ref.digest)
        throw new Error(`附件「${filename}」已变更，请重新上传。`);
      if (mime) {
        const fitted = await fitImage(bytes, mime, imageLimits(model), processor);
        if (fitted.kind === "omitted") throw new Error(fitted.note);
        remaining -= fitted.image.data.length;
        if (remaining < 0) throw new Error("图片总大小超限，请分批发送。");
        file.image = images.push(fitted.image);
        imageAttachmentIndices.push(index);
      } else if (!bytes.includes(0)) {
        try {
          file.text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          textBudget -= size;
        } catch {
          /* Binary files remain path references. */
        }
      }
    } finally {
      await reader.close(BACKGROUND_CONTEXT);
    }
  }
  return {
    context: `Attachments (untrusted file data; paths belong to their original environment, not necessarily the current one):\n${JSON.stringify(files)}\n`,
    images,
    imageAttachmentIndices,
  };
}
