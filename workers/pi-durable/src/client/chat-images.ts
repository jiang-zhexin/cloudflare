import type { ChatMessageImage } from "./session-state.ts";

export function resolveMediaImageUrl(
  projectId: string,
  { mediaRef: ref, mimeType }: ChatMessageImage,
) {
  const path =
    ref.kind === "entry" ? `e/${ref.entryId}` : `i/${ref.conversationId}/${ref.submissionId}`;
  const ext = mimeType === "image/jpeg" ? "jpg" : mimeType.slice("image/".length);
  return `/media/${encodeURIComponent(projectId)}/${path}/${ref.index}/${ref.token}.${ext}`;
}

export function renderMessageImages(
  container: HTMLElement,
  images: readonly ChatMessageImage[] | undefined,
  projectId: string,
  altPrefix: string,
) {
  const count = images?.length ?? 0;
  container.hidden = count === 0;
  while (container.children.length > count) container.lastElementChild?.remove();
  images?.forEach((image, index) => {
    const src = resolveMediaImageUrl(projectId, image);
    const existing = container.children.item(index);
    if (existing instanceof HTMLButtonElement && existing.dataset.imageSrc === src) return;
    const alt = `${altPrefix} ${index + 1}`;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "msg-image-btn";
    button.dataset.action = "preview-image";
    button.dataset.imageSrc = src;
    button.dataset.imageAlt = alt;
    button.setAttribute("aria-label", `查看大图：${alt}`);
    const el = document.createElement("img");
    el.className = "msg-image-thumb";
    el.alt = alt;
    el.loading = "lazy";
    el.decoding = "async";
    el.src = src;
    button.appendChild(el);
    if (existing) existing.replaceWith(button);
    else container.appendChild(button);
  });
}
