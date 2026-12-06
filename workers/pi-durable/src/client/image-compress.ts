import {
  isSupportedPromptImageMimeType,
  MAX_PROMPT_IMAGE_BASE64_CHARACTERS,
  type MediaImageRef,
  type PromptImageInput,
  type PromptImageMimeType,
} from "@/shared/protocol.ts";

const MAX_IMAGE_EDGE_PX = 2000;
const TARGET_MAX_BASE64_CHARS = 1_500_000;
const PASSTHROUGH_MAX_RAW_BYTES = 750_000;
const PASSTHROUGH_GIF_MAX_RAW_BYTES = 1_000_000;
const MAX_INPUT_FILE_BYTES = 32 * 1024 * 1024;
const QUALITY_STEPS = [0.86, 0.76, 0.64, 0.52] as const;
const MAX_SCALE_ROUNDS = 4;
const BASE64_CHUNK_SIZE = 0x8000;

export interface PendingPromptImage {
  readonly id: string;
  readonly name: string;
  readonly mimeType: PromptImageMimeType;
  readonly data: string;
  readonly previewUrl: string;
  readonly isObjectUrl: boolean;
  readonly width?: number;
  readonly height?: number;
}

export function createImageDataUrl(mimeType: PromptImageMimeType, data: string): string {
  return `data:${mimeType};base64,${data}`;
}

const MIME_TYPE_EXTENSION: Readonly<Record<PromptImageMimeType, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};

export function resolveMediaImageUrl(
  projectId: string,
  ref: MediaImageRef,
  mimeType: PromptImageMimeType,
): string {
  const encodedProjectId = encodeURIComponent(projectId);
  const ext = MIME_TYPE_EXTENSION[mimeType];
  if (ref.kind === "entry") {
    return `/media/${encodedProjectId}/e/${ref.entryId}/${ref.index}/${ref.token}.${ext}`;
  }
  return `/media/${encodedProjectId}/i/${ref.conversationId}/${ref.submissionId}/${ref.index}/${ref.token}.${ext}`;
}

export function revokePendingImage(image: PendingPromptImage): void {
  if (image.isObjectUrl) {
    URL.revokeObjectURL(image.previewUrl);
  }
}

export function createPendingImageFromStored(
  image: PromptImageInput,
  index: number,
): PendingPromptImage {
  return {
    id: crypto.randomUUID(),
    name: `图片 ${index + 1}`,
    mimeType: image.mimeType,
    data: image.data,
    previewUrl: createImageDataUrl(image.mimeType, image.data),
    isObjectUrl: false,
  };
}

export async function loadPendingImageFromUrl(
  url: string,
  mimeType: PromptImageMimeType,
  index: number,
  signal?: AbortSignal,
): Promise<PendingPromptImage> {
  const response = await fetch(url, {
    credentials: "omit",
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) {
    throw new Error(`无法加载历史图片 ${index + 1}（HTTP ${response.status}）`);
  }
  const blob = await response.blob();
  const data = await blobToBase64(blob);
  return {
    id: crypto.randomUUID(),
    name: `图片 ${index + 1}`,
    mimeType,
    data,
    previewUrl: url,
    isObjectUrl: false,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + BASE64_CHUNK_SIZE, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  return bytesToBase64(new Uint8Array(buffer));
}

interface DecodedImageSource {
  readonly source: CanvasImageSource;
  readonly width: number;
  readonly height: number;
  readonly close: () => void;
}

async function decodeImage(blob: Blob): Promise<DecodedImageSource> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
    } catch {
      // Fall back to HTMLImageElement decoding below.
    }
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.decoding = "async";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("无法解码该图片文件。"));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      close: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (error) {
    URL.revokeObjectURL(objectUrl);
    throw error;
  }
}

async function encodeCanvas(
  source: CanvasImageSource,
  width: number,
  height: number,
  mimeType: PromptImageMimeType,
  quality?: number,
): Promise<Blob | null> {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));

  const draw = (ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D): void => {
    if (mimeType === "image/jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, safeW, safeH);
    }
    ctx.drawImage(source, 0, 0, safeW, safeH);
  };

  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(safeW, safeH);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    draw(ctx);
    return canvas.convertToBlob({
      type: mimeType,
      ...(quality === undefined ? {} : { quality }),
    });
  }

  const canvas = document.createElement("canvas");
  canvas.width = safeW;
  canvas.height = safeH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  draw(ctx);

  return new Promise<Blob | null>((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

let cachedWebpEncodeSupport: boolean | null = null;

async function supportsWebpEncoding(): Promise<boolean> {
  if (cachedWebpEncodeSupport !== null) return cachedWebpEncodeSupport;
  try {
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(1, 1);
      const ctx = canvas.getContext("2d");
      ctx?.fillRect(0, 0, 1, 1);
      const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.8 });
      cachedWebpEncodeSupport = blob.type === "image/webp";
      return cachedWebpEncodeSupport;
    }
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((result) => resolve(result), "image/webp", 0.8),
    );
    cachedWebpEncodeSupport = blob?.type === "image/webp";
    return cachedWebpEncodeSupport;
  } catch {
    cachedWebpEncodeSupport = false;
    return false;
  }
}

function estimateBase64Length(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

export async function compressPromptImage(file: File): Promise<PendingPromptImage> {
  const rawName = file.name?.trim() || "粘贴的图片";
  if (file.size === 0) {
    throw new Error(`图片「${rawName}」内容为空。`);
  }
  if (file.size > MAX_INPUT_FILE_BYTES) {
    throw new Error(`图片「${rawName}」过大（超过 32 MB），请选择更小的图片。`);
  }
  if (file.type && !file.type.startsWith("image/")) {
    throw new Error(`「${rawName}」不是受支持的图片文件。`);
  }

  const decoded = await decodeImage(file);
  try {
    const { width, height } = decoded;
    if (width <= 0 || height <= 0) {
      throw new Error(`无法读取图片「${rawName}」的尺寸。`);
    }

    const maxEdge = Math.max(width, height);

    // Keep small GIFs (including animated GIFs) and small PNG/WebP screenshots untouched.
    if (
      file.type === "image/gif" &&
      maxEdge <= MAX_IMAGE_EDGE_PX &&
      file.size <= PASSTHROUGH_GIF_MAX_RAW_BYTES
    ) {
      const data = await blobToBase64(file);
      return {
        id: crypto.randomUUID(),
        name: rawName,
        mimeType: "image/gif",
        data,
        previewUrl: URL.createObjectURL(file),
        isObjectUrl: true,
        width,
        height,
      };
    }

    if (
      (file.type === "image/png" || file.type === "image/webp") &&
      maxEdge <= MAX_IMAGE_EDGE_PX &&
      file.size <= PASSTHROUGH_MAX_RAW_BYTES
    ) {
      const data = await blobToBase64(file);
      return {
        id: crypto.randomUUID(),
        name: rawName,
        mimeType: file.type,
        data,
        previewUrl: URL.createObjectURL(file),
        isObjectUrl: true,
        width,
        height,
      };
    }

    const scale = maxEdge > MAX_IMAGE_EDGE_PX ? MAX_IMAGE_EDGE_PX / maxEdge : 1;
    let targetW = Math.max(1, Math.round(width * scale));
    let targetH = Math.max(1, Math.round(height * scale));

    const canWebp = await supportsWebpEncoding();
    const preferredMime: PromptImageMimeType =
      file.type === "image/jpeg" ? "image/jpeg" : canWebp ? "image/webp" : "image/jpeg";

    let bestBlob: Blob | null = null;
    let bestMime: PromptImageMimeType = preferredMime;
    let bestW = targetW;
    let bestH = targetH;

    for (let round = 0; round < MAX_SCALE_ROUNDS; round++) {
      for (const quality of QUALITY_STEPS) {
        const blob = await encodeCanvas(decoded.source, targetW, targetH, preferredMime, quality);
        if (!blob) continue;
        const actualMime = isSupportedPromptImageMimeType(blob.type) ? blob.type : preferredMime;
        bestBlob = blob;
        bestMime = actualMime;
        bestW = targetW;
        bestH = targetH;
        if (estimateBase64Length(blob.size) <= TARGET_MAX_BASE64_CHARS) {
          const data = await blobToBase64(blob);
          return {
            id: crypto.randomUUID(),
            name: rawName,
            mimeType: actualMime,
            data,
            previewUrl: URL.createObjectURL(blob),
            isObjectUrl: true,
            width: targetW,
            height: targetH,
          };
        }
      }
      targetW = Math.max(1, Math.round(targetW * 0.75));
      targetH = Math.max(1, Math.round(targetH * 0.75));
    }

    if (bestBlob && estimateBase64Length(bestBlob.size) <= MAX_PROMPT_IMAGE_BASE64_CHARACTERS) {
      const data = await blobToBase64(bestBlob);
      return {
        id: crypto.randomUUID(),
        name: rawName,
        mimeType: bestMime,
        data,
        previewUrl: URL.createObjectURL(bestBlob),
        isObjectUrl: true,
        width: bestW,
        height: bestH,
      };
    }

    throw new Error(`图片「${rawName}」压缩后仍超过大小限制，请尝试裁切或降低分辨率。`);
  } finally {
    decoded.close();
  }
}
