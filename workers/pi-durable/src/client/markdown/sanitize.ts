const SAFE_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const SAFE_IMAGE_PROTOCOLS = new Set(["http:", "https:"]);

export const SAFE_HTML_ELEMENTS = [
  "a",
  "abbr",
  "b",
  "blockquote",
  "br",
  "caption",
  "code",
  "dd",
  "del",
  "details",
  "div",
  "dl",
  "dt",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "ins",
  "kbd",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "rp",
  "rt",
  "ruby",
  "s",
  "small",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
  "wbr",
] as const;

export const SAFE_HTML_ATTRIBUTES = [
  "align",
  "colspan",
  "dir",
  "href",
  "lang",
  "open",
  "rowspan",
  "scope",
  "title",
] as const;

export const SAFE_INLINE_PAIR_TAGS = new Set<string>([
  "abbr",
  "b",
  "code",
  "del",
  "em",
  "i",
  "ins",
  "kbd",
  "mark",
  "rp",
  "rt",
  "ruby",
  "s",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "u",
]);

export const SAFE_INLINE_VOID_TAGS = new Set<string>(["br", "hr", "wbr"]);

type DOMPurifyModule = (typeof import("dompurify"))["default"];
let domPurifyPromise: Promise<DOMPurifyModule> | null = null;

function loadDOMPurify(): Promise<DOMPurifyModule> {
  domPurifyPromise ??= import("dompurify").then((mod) => mod.default);
  return domPurifyPromise;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates and normalizes a hyperlink URL against a strict protocol allowlist.
 * Returns null if the URL is unsafe or malformed.
 */
export function sanitizeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) return null;

  if (trimmed.startsWith("#")) return trimmed;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;

  try {
    const parsed = new URL(trimmed, "https://example.invalid");
    // Reject relative inputs without an explicit protocol unless handled above
    const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
    if (!hasExplicitScheme) return null;
    if (!SAFE_LINK_PROTOCOLS.has(parsed.protocol)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Validates an image source URL. Only allows http(s) and same-origin relative paths.
 */
export function sanitizeImageSrc(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;

  try {
    const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
    if (!hasExplicitScheme) return null;
    const parsed = new URL(trimmed);
    if (!SAFE_IMAGE_PROTOCOLS.has(parsed.protocol)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Post-processes sanitized DOM nodes to enforce link safety and wrap raw HTML tables.
 */
function hardenSanitizedSubtree(root: Element): void {
  const anchors = root.querySelectorAll<HTMLAnchorElement>("a");
  for (const anchor of anchors) {
    const href = anchor.getAttribute("href");
    if (href === null) continue;
    const safe = sanitizeHref(href);
    if (safe === null) {
      anchor.removeAttribute("href");
    } else {
      anchor.setAttribute("href", safe);
      if (!safe.startsWith("#")) {
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
      }
    }
  }

  const tables = root.querySelectorAll<HTMLTableElement>("table");
  for (const table of tables) {
    if (table.parentElement?.classList.contains("md-table-wrap")) continue;
    const wrapper = document.createElement("div");
    wrapper.className = "md-table-wrap";
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", "数据表格");
    table.replaceWith(wrapper);
    wrapper.appendChild(table);
  }
}

/**
 * Safely renders a limited allowlisted HTML snippet into `target`.
 * Uses the native Sanitizer API (`Element.setHTML`) when available, and lazily loads
 * DOMPurify as a fallback on browsers without native support (e.g. Safari).
 */
export function setSafeHtml(target: HTMLElement, html: string): void {
  const trimmed = html.trim();
  if (!trimmed) {
    target.replaceChildren();
    return;
  }

  if ("setHTML" in Element.prototype && typeof target.setHTML === "function") {
    target.setHTML(trimmed, {
      sanitizer: {
        elements: [...SAFE_HTML_ELEMENTS],
        attributes: [...SAFE_HTML_ATTRIBUTES],
      },
    });
    hardenSanitizedSubtree(target);
    return;
  }

  // Fallback path: lazily load DOMPurify only for browsers lacking native setHTML().
  const version = String(Number(target.dataset.sanitizeVersion ?? "0") + 1);
  target.dataset.sanitizeVersion = version;

  void loadDOMPurify().then((DOMPurify) => {
    if (!target.isConnected || target.dataset.sanitizeVersion !== version) return;
    const clean = DOMPurify.sanitize(trimmed, {
      ALLOWED_TAGS: [...SAFE_HTML_ELEMENTS, "#text"],
      ALLOWED_ATTR: [...SAFE_HTML_ATTRIBUTES],
      ALLOW_ARIA_ATTR: false,
      ALLOW_DATA_ATTR: false,
      KEEP_CONTENT: false,
    });
    target.innerHTML = clean;
    hardenSanitizedSubtree(target);
  });
}

/**
 * Parses safe attributes from a raw HTML opening tag string (e.g. `<abbr title="...">`).
 * Only returns attributes on the allowlist.
 */
export function parseSafeOpeningTag(
  rawTag: string,
): { tag: string; selfClosing: boolean; attrs: ReadonlyArray<readonly [string, string]> } | null {
  const match = /^<([a-zA-Z][a-zA-Z0-9-]*)(\s[\s\S]*?)?\s*(\/?)>$/.exec(rawTag.trim());
  if (!match) return null;
  const tag = (match[1] ?? "").toLowerCase();
  const attrSource = match[2] ?? "";
  const selfClosing = match[3] === "/";

  const allowedAttrs = new Set<string>(SAFE_HTML_ATTRIBUTES);
  const attrs: Array<readonly [string, string]> = [];
  const attrRe = /([a-zA-Z][a-zA-Z0-9-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const attrMatch of attrSource.matchAll(attrRe)) {
    const name = (attrMatch[1] ?? "").toLowerCase();
    if (!allowedAttrs.has(name)) continue;
    const rawValue = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
    if (name === "href") {
      const safe = sanitizeHref(rawValue);
      if (safe !== null) attrs.push([name, safe]);
      continue;
    }
    attrs.push([name, rawValue]);
  }

  return { tag, selfClosing, attrs };
}

export function parseClosingTagName(rawTag: string): string | null {
  const match = /^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>$/.exec(rawTag.trim());
  return match?.[1] ? match[1].toLowerCase() : null;
}
