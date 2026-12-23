let fileShareSupported: boolean | null = null;

const IMAGE_MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/bmp": "bmp",
};

function stripMimeParams(raw: string | undefined): string {
  if (!raw) return "";
  return (raw.split(";")[0] ?? "").trim().toLowerCase();
}

function extractFilenameFromUrl(url: URL): string | undefined {
  const segment = url.pathname.split("/").at(-1);
  if (!segment) return undefined;
  try {
    const decoded = decodeURIComponent(segment).trim();
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeImageFilename(rawAlt: string | undefined, mimeType: string): string {
  let stripped = "";
  for (const ch of (rawAlt ?? "").trim()) {
    const code = ch.charCodeAt(0);
    stripped += code <= 0x1f || code === 0x7f ? "_" : ch;
  }
  const cleaned = stripped
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/^\.+|[. ]+$/g, "")
    .slice(0, 80);

  const ext = IMAGE_MIME_EXTENSIONS[mimeType] ?? "png";
  if (cleaned && cleaned !== "图片预览") {
    return /\.[a-z0-9]{1,10}$/i.test(cleaned) ? cleaned : `${cleaned}.${ext}`;
  }
  return `image.${ext}`;
}

export function supportsWebFileShare(): boolean {
  if (fileShareSupported !== null) return fileShareSupported;
  if (
    typeof navigator === "undefined" ||
    typeof navigator.share !== "function" ||
    typeof navigator.canShare !== "function" ||
    typeof File === "undefined"
  ) {
    fileShareSupported = false;
    return false;
  }

  try {
    const probe = new File([new Uint8Array(1)], "probe.png", { type: "image/png" });
    fileShareSupported = navigator.canShare({ files: [probe] });
  } catch {
    fileShareSupported = false;
  }
  return fileShareSupported;
}

export function isShareableMediaLink(rawHref: string): boolean {
  if (typeof window === "undefined" || !supportsWebFileShare()) return false;
  try {
    const parsed = new URL(rawHref, window.location.origin);
    return parsed.origin === window.location.origin && parsed.pathname.startsWith("/media/");
  } catch {
    return false;
  }
}

export function isShareableImageSrc(rawSrc: string): boolean {
  if (typeof window === "undefined" || !rawSrc || !supportsWebFileShare()) return false;
  if (rawSrc.startsWith("blob:") || rawSrc.startsWith("data:image/")) return true;
  try {
    return new URL(rawSrc, window.location.origin).origin === window.location.origin;
  } catch {
    return false;
  }
}

function triggerDownload(href: string, filename?: string): void {
  const link = document.createElement("a");
  link.href = href;
  if (filename) link.download = filename;
  link.rel = "noopener noreferrer";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

async function fetchAsFile(url: string, resolveName: (mimeType: string) => string): Promise<File> {
  const response = await fetch(url, { credentials: "same-origin" });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const blob = await response.blob();
  const mimeType = stripMimeParams(blob.type);
  const filename = resolveName(mimeType);
  return new File([blob], filename, mimeType ? { type: mimeType } : undefined);
}

async function tryShareFile(file: File): Promise<"shared" | "canceled" | "fallback"> {
  const shareData: ShareData = { files: [file] };
  if (!navigator.canShare(shareData)) return "fallback";
  try {
    await navigator.share(shareData);
    return "shared";
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return "canceled";
    }
    return "fallback";
  }
}

/**
 * Intercepts clicks on same-origin `/media/` links in Markdown: attempts native OS file sharing
 * and silently falls back to normal download on any non-cancellation error.
 */
export async function shareMediaLink(anchor: HTMLAnchorElement): Promise<void> {
  if (anchor.dataset.sharing === "true") return;

  const parsed = new URL(anchor.href, window.location.origin);
  const fallbackName = extractFilenameFromUrl(parsed) ?? anchor.textContent?.trim() ?? "download";

  anchor.dataset.sharing = "true";
  anchor.setAttribute("aria-busy", "true");
  try {
    const file = await fetchAsFile(parsed.href, () => fallbackName);
    const outcome = await tryShareFile(file);
    if (outcome === "fallback") {
      triggerDownload(parsed.href, file.name);
    }
  } catch {
    triggerDownload(parsed.href, fallbackName);
  } finally {
    delete anchor.dataset.sharing;
    anchor.removeAttribute("aria-busy");
  }
}

/**
 * Shares the currently previewed lightbox image, falling back to download on error.
 */
export async function shareImageFromButton(button: HTMLButtonElement): Promise<void> {
  if (!supportsWebFileShare() || button.dataset.sharing === "true") return;

  const src = button.dataset.shareUrl;
  const alt = button.dataset.shareAlt;
  if (!src) return;

  const resolveName = (mimeType: string): string => {
    if (!src.startsWith("blob:") && !src.startsWith("data:")) {
      try {
        const parsed = new URL(src, window.location.origin);
        if (parsed.pathname.includes("/f/")) {
          const name = extractFilenameFromUrl(parsed);
          if (name) return name;
        }
      } catch {
        // Fall through to sanitized alt name.
      }
    }
    return sanitizeImageFilename(alt, mimeType);
  };

  button.dataset.sharing = "true";
  button.setAttribute("aria-busy", "true");
  try {
    const file = await fetchAsFile(src, resolveName);
    const outcome = await tryShareFile(file);
    if (outcome === "fallback") {
      triggerDownload(src, file.name);
    }
  } catch {
    triggerDownload(src, resolveName("image/png"));
  } finally {
    delete button.dataset.sharing;
    button.removeAttribute("aria-busy");
  }
}
