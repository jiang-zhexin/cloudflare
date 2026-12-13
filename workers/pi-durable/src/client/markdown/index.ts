export { highlightCodeElement, normalizeLang } from "./highlight.ts";
export { renderMathInto } from "./math.ts";
export { MarkdownStreamRenderer, type MarkdownRenderOptions } from "./renderer.ts";
export { sanitizeHref, sanitizeImageSrc, setSafeHtml } from "./sanitize.ts";

const copyTimers = new WeakMap<HTMLButtonElement, number>();

/**
 * Copies the raw code text belonging to a rendered `.md-code-block` from its copy button,
 * and shows a brief accessible confirmation state.
 */
export async function copyCodeFromButton(button: HTMLButtonElement): Promise<void> {
  const block = button.closest(".md-code-block");
  const codeEl = block?.querySelector<HTMLElement>("[data-md-code]");
  const code = codeEl?.textContent;
  if (code === undefined || code === null) return;

  return copyTextFromButton(button, code);
}

export async function copyTextFromButton(button: HTMLButtonElement, text: string): Promise<void> {
  const label = button.querySelector("span") ?? button;
  try {
    await navigator.clipboard.writeText(text);
    button.dataset.copied = "true";
    label.textContent = "已复制";
  } catch {
    button.dataset.copied = "false";
    label.textContent = "复制失败";
  }

  const prevTimer = copyTimers.get(button);
  if (prevTimer !== undefined) {
    window.clearTimeout(prevTimer);
  }

  const timer = window.setTimeout(() => {
    copyTimers.delete(button);
    if (!button.isConnected) return;
    delete button.dataset.copied;
    label.textContent = "复制";
  }, 1800);
  copyTimers.set(button, timer);
}
