import { createPiImages } from "@earendil-works/pi-durable/images/pi-images";
import {
  DEFAULT_IMAGE_LIMITS,
  type ImageLimits,
  type ImageProcessor,
} from "@earendil-works/pi-durable/tools";
import piImagesWasmUrl from "@earendil-works/pi-images/pi-images.wasm?url";

import {
  isSupportedPromptImageMimeType,
  type MediaImageRef,
  type PromptImageInput,
  type PromptImageMimeType,
} from "@/shared/protocol.ts";

export interface PendingPromptImage {
  readonly id: string;
  readonly name: string;
  readonly mimeType: PromptImageMimeType;
  readonly data: string;
  readonly previewUrl: string;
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
  const data = (await response.bytes()).toBase64();
  return {
    id: crypto.randomUUID(),
    name: `图片 ${index + 1}`,
    mimeType,
    data,
    previewUrl: url,
  };
}

let cachedProcessor: ImageProcessor | undefined;

function getImageProcessor(): ImageProcessor {
  if (cachedProcessor === undefined) {
    const module = WebAssembly.compileStreaming(fetch(piImagesWasmUrl)).catch((error: unknown) => {
      if (cachedProcessor === created) {
        cachedProcessor = undefined;
      }
      throw error;
    });
    const created = createPiImages(module);
    cachedProcessor = created;
  }
  return cachedProcessor;
}

export async function compressPromptImage(
  file: File,
  limits: ImageLimits = DEFAULT_IMAGE_LIMITS,
): Promise<PendingPromptImage> {
  const rawName = file.name?.trim() || "粘贴的图片";
  if (file.size === 0) {
    throw new Error(`图片「${rawName}」内容为空。`);
  }
  if (file.type && !file.type.startsWith("image/")) {
    throw new Error(`「${rawName}」不是受支持的图片文件。`);
  }

  const bytes = await file.bytes();
  const prepared = await getImageProcessor().prepare(
    bytes,
    file.type || "application/octet-stream",
    limits,
  );

  if (prepared === undefined || !isSupportedPromptImageMimeType(prepared.mimeType)) {
    throw new Error(`无法处理图片「${rawName}」，仅支持 PNG、JPEG、GIF、WebP 和 BMP 格式。`);
  }

  return {
    id: crypto.randomUUID(),
    name: rawName,
    mimeType: prepared.mimeType,
    data: prepared.data,
    previewUrl: createImageDataUrl(prepared.mimeType, prepared.data),
    ...(prepared.resized === undefined
      ? {}
      : {
          width: prepared.resized.to.width,
          height: prepared.resized.to.height,
        }),
  };
}
