import { Marked, type Token, type Tokens } from "marked";

import { updateWithBottomFollow } from "@/client/chat-layout.ts";

import { highlightCodeElement, normalizeLang } from "./highlight.ts";
import { mathExtensions, renderMathInto, type MathToken } from "./math.ts";
import {
  parseClosingTagName,
  parseSafeOpeningTag,
  SAFE_INLINE_PAIR_TAGS,
  SAFE_INLINE_VOID_TAGS,
  sanitizeHref,
  sanitizeImageSrc,
  setSafeHtml,
} from "./sanitize.ts";

interface SafeDetailsBlock {
  type: "safeDetails";
  raw: string;
  open: boolean;
  summaryHtml: string;
  bodyTokens: readonly RenderBlockToken[];
}

type RenderBlockToken = Token | MathToken | SafeDetailsBlock;

const mdParser = new Marked({
  gfm: true,
  breaks: true,
});
mdParser.use({
  extensions: mathExtensions,
  tokenizer: {
    // Disable GFM extended bare-URL autolinks; explicit [text](url) and <url> still work.
    url() {
      return undefined;
    },
  },
});

const mdPlainParser = new Marked({
  gfm: true,
  breaks: true,
});
mdPlainParser.use({
  extensions: mathExtensions,
  tokenizer: {
    // Pure Markdown mode: disable bare-URL autolinks and raw HTML block/inline parsing.
    url() {
      return undefined;
    },
    html() {
      return undefined;
    },
    tag() {
      return undefined;
    },
  },
});

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: "\u00a0",
  quot: '"',
};

function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const codePoint = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : full;
    }
    if (body.startsWith("#")) {
      const codePoint = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : full;
    }
    return NAMED_ENTITIES[body] ?? full;
  });
}

function isMathToken(token: RenderBlockToken): token is MathToken {
  return token.type === "mathBlock" || token.type === "mathInline";
}

function isSafeDetailsBlock(token: RenderBlockToken): token is SafeDetailsBlock {
  return token.type === "safeDetails";
}

/**
 * Groups cross-block `<details>...</details>` HTML pairs so inner Markdown tokens
 * render natively inside a single `<details>` element.
 */
function groupBlockTokens(tokens: readonly Token[]): RenderBlockToken[] {
  const result: RenderBlockToken[] = [];
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i];
    if (!token) break;

    if (token.type === "space") {
      i += 1;
      continue;
    }

    if (token.type === "html") {
      const openMatch = /^\s*<details(\s[^>]*)?>([\s\S]*)$/i.exec(token.raw);
      if (openMatch) {
        const attrsStr = openMatch[1] ?? "";
        const isOpen = /\bopen\b/i.test(attrsStr);
        let restAfterOpen = openMatch[2] ?? "";
        let rawAccum = token.raw;

        // Check if closing </details> is inside this very same html token
        const selfCloseIdx = restAfterOpen.search(/<\/details\s*>/i);
        if (selfCloseIdx !== -1) {
          const innerChunk = restAfterOpen.slice(0, selfCloseIdx);
          const { summaryHtml, remainingMd } = extractSummary(innerChunk);
          const innerTokens = remainingMd.trim()
            ? groupBlockTokens(mdParser.lexer(remainingMd))
            : [];
          result.push({
            type: "safeDetails",
            raw: rawAccum,
            open: isOpen,
            summaryHtml,
            bodyTokens: innerTokens,
          });
          i += 1;
          continue;
        }

        // Gather following tokens until matching </details>
        const collected: Token[] = [];
        let depth = 1;
        let j = i + 1;
        let summaryHtml = "";
        const initialExtract = extractSummary(restAfterOpen);
        summaryHtml = initialExtract.summaryHtml;
        restAfterOpen = initialExtract.remainingMd;
        if (restAfterOpen.trim()) {
          collected.push(...mdParser.lexer(restAfterOpen));
        }

        while (j < tokens.length && depth > 0) {
          const cur = tokens[j];
          if (!cur) break;
          rawAccum += cur.raw;

          if (cur.type === "html") {
            const opens = cur.raw.match(/<details(?:\s[^>]*)?>/gi)?.length ?? 0;
            const closes = cur.raw.match(/<\/details\s*>/gi)?.length ?? 0;

            if (!summaryHtml && depth === 1) {
              const extracted = extractSummary(cur.raw);
              if (extracted.summaryHtml) {
                summaryHtml = extracted.summaryHtml;
                const leftover = extracted.remainingMd.replace(/<\/details\s*>/gi, "").trim();
                if (leftover) collected.push(...mdParser.lexer(leftover));
                depth += opens - closes;
                j += 1;
                continue;
              }
            }

            if (depth + opens - closes <= 0) {
              const beforeClose = cur.raw.replace(/<\/details\s*>[\s\S]*$/i, "").trim();
              if (beforeClose) collected.push(...mdParser.lexer(beforeClose));
              depth = 0;
              j += 1;
              break;
            }

            depth += opens - closes;
            collected.push(cur);
          } else {
            collected.push(cur);
          }
          j += 1;
        }

        result.push({
          type: "safeDetails",
          raw: rawAccum,
          open: isOpen,
          summaryHtml,
          bodyTokens: groupBlockTokens(collected),
        });
        i = j;
        continue;
      }
    }

    result.push(token);
    i += 1;
  }

  return result;
}

function extractSummary(html: string): { summaryHtml: string; remainingMd: string } {
  const match = /<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary\s*>/i.exec(html);
  if (!match) return { summaryHtml: "", remainingMd: html };
  const summaryHtml = (match[1] ?? "").trim();
  const remainingMd = html.slice(0, match.index) + html.slice(match.index + match[0].length);
  return { summaryHtml, remainingMd };
}

function collectBlockTokens(tokens: readonly Token[], allowHtml: boolean): RenderBlockToken[] {
  if (!allowHtml) {
    return tokens.filter((token) => token.type !== "space");
  }
  return groupBlockTokens(tokens);
}

function renderInlineTokens(
  tokens: readonly Token[],
  container: Node,
  allowHtml: boolean,
  inLink = false,
): void {
  const stack: Array<{ tag: string; node: HTMLElement }> = [];
  const currentParent = (): Node => stack[stack.length - 1]?.node ?? container;
  const isInsideLink = (): boolean =>
    inLink ||
    stack.some((entry) => entry.tag === "a") ||
    (container instanceof Element && container.closest("a") !== null);

  for (const rawToken of tokens) {
    const token = rawToken as RenderBlockToken;

    if (isMathToken(token)) {
      const span = document.createElement("span");
      span.className = "md-math-inline";
      renderMathInto(span, token.text, false);
      currentParent().appendChild(span);
      continue;
    }

    switch (token.type) {
      case "text": {
        const textToken = token as Tokens.Text;
        if (textToken.tokens && textToken.tokens.length > 0) {
          renderInlineTokens(textToken.tokens, currentParent(), allowHtml, isInsideLink());
        } else {
          currentParent().appendChild(document.createTextNode(decodeHtmlEntities(textToken.text)));
        }
        break;
      }
      case "escape": {
        const esc = token as Tokens.Escape;
        currentParent().appendChild(document.createTextNode(decodeHtmlEntities(esc.text)));
        break;
      }
      case "strong": {
        const strong = token as Tokens.Strong;
        const el = document.createElement("strong");
        renderInlineTokens(strong.tokens, el, allowHtml, isInsideLink());
        currentParent().appendChild(el);
        break;
      }
      case "em": {
        const em = token as Tokens.Em;
        const el = document.createElement("em");
        renderInlineTokens(em.tokens, el, allowHtml, isInsideLink());
        currentParent().appendChild(el);
        break;
      }
      case "del": {
        const del = token as Tokens.Del;
        const el = document.createElement("del");
        renderInlineTokens(del.tokens, el, allowHtml, isInsideLink());
        currentParent().appendChild(el);
        break;
      }
      case "codespan": {
        const codeToken = token as Tokens.Codespan;
        const el = document.createElement("code");
        el.className = "md-inline-code";
        el.textContent = decodeHtmlEntities(codeToken.text);
        currentParent().appendChild(el);
        break;
      }
      case "br": {
        currentParent().appendChild(document.createElement("br"));
        break;
      }
      case "link": {
        const link = token as Tokens.Link;
        const safeHref = sanitizeHref(link.href);
        if (safeHref === null) {
          const fallback = document.createElement("span");
          renderInlineTokens(link.tokens, fallback, allowHtml, isInsideLink());
          currentParent().appendChild(fallback);
          break;
        }
        const a = document.createElement("a");
        a.href = safeHref;
        if (link.title) a.title = decodeHtmlEntities(link.title);
        if (!safeHref.startsWith("#")) {
          a.target = "_blank";
          a.rel = "noopener noreferrer";
        }
        renderInlineTokens(link.tokens, a, allowHtml, true);
        currentParent().appendChild(a);
        break;
      }
      case "image": {
        const imgToken = token as Tokens.Image;
        const safeSrc = sanitizeImageSrc(imgToken.href);
        const altText = decodeHtmlEntities(imgToken.text);
        if (safeSrc === null) {
          currentParent().appendChild(document.createTextNode(altText || "[图片]"));
          break;
        }
        const img = document.createElement("img");
        img.className = "md-image";
        img.src = safeSrc;
        img.alt = altText;
        if (imgToken.title) img.title = decodeHtmlEntities(imgToken.title);
        img.loading = "lazy";
        img.decoding = "async";
        img.referrerPolicy = "no-referrer";

        if (isInsideLink()) {
          currentParent().appendChild(img);
          break;
        }

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "md-image-btn";
        btn.dataset.action = "preview-image";
        btn.dataset.imageSrc = safeSrc;
        btn.dataset.imageAlt = altText || "图片预览";
        btn.setAttribute("aria-label", altText ? `查看大图：${altText}` : "查看大图");
        btn.appendChild(img);
        currentParent().appendChild(btn);
        break;
      }
      case "html": {
        const htmlToken = token as Tokens.HTML | Tokens.Tag;
        if (!allowHtml) {
          currentParent().appendChild(document.createTextNode(htmlToken.raw));
          break;
        }
        const raw = htmlToken.raw.trim();

        const closingTag = parseClosingTagName(raw);
        if (closingTag) {
          // Pop back to matching open tag if present on the inline stack.
          for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
            if (stack[idx]?.tag === closingTag) {
              stack.length = idx;
              break;
            }
          }
          break;
        }

        const opening = parseSafeOpeningTag(raw);
        if (opening) {
          if (SAFE_INLINE_VOID_TAGS.has(opening.tag)) {
            currentParent().appendChild(document.createElement(opening.tag));
            break;
          }
          if (SAFE_INLINE_PAIR_TAGS.has(opening.tag)) {
            const el = document.createElement(opening.tag);
            for (const [name, value] of opening.attrs) {
              el.setAttribute(name, value);
            }
            currentParent().appendChild(el);
            if (!opening.selfClosing) {
              stack.push({ tag: opening.tag, node: el });
            }
            break;
          }
          // Unsafe or unsupported opening tag: drop silently.
          break;
        }

        // Complex inline HTML fragment: route through allowlisted sanitizer.
        const host = document.createElement("span");
        host.className = "md-safe-html-inline";
        setSafeHtml(host, raw);
        currentParent().appendChild(host);
        break;
      }
      default: {
        if ("raw" in token && typeof token.raw === "string") {
          currentParent().appendChild(document.createTextNode(token.raw));
        }
        break;
      }
    }
  }
}

function createCodeButton(label: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "md-copy-btn";
  button.textContent = label;
  return button;
}

function createCodeBlock(code: string, rawLang: string | undefined, shouldHighlight: boolean) {
  const normalizedLang = normalizeLang(rawLang);
  const displayLang = rawLang?.trim().split(/[\s{]/, 1)[0] || "text";

  const wrapper = document.createElement("div");
  wrapper.className = "md-code-block";
  wrapper.dataset.lang = normalizedLang;

  const head = document.createElement("div");
  head.className = "md-code-head";

  const langLabel = document.createElement("span");
  langLabel.className = "md-code-lang";
  langLabel.textContent = displayLang;

  const copyBtn = createCodeButton("复制");
  copyBtn.dataset.action = "copy-code";
  copyBtn.setAttribute("aria-label", `复制 ${displayLang} 代码`);

  head.appendChild(langLabel);
  head.appendChild(copyBtn);

  const pre = document.createElement("pre");
  pre.className = "md-code-pre";
  pre.setAttribute("role", "region");
  pre.setAttribute("aria-label", `${displayLang} 代码块`);
  pre.tabIndex = 0;

  const codeEl = document.createElement("code");
  codeEl.dataset.mdCode = "";
  codeEl.textContent = code;

  pre.appendChild(codeEl);
  wrapper.appendChild(head);
  wrapper.appendChild(pre);

  if (shouldHighlight && normalizedLang) {
    highlightCodeElement(codeEl, code, normalizedLang);
  }

  return { wrapper, head, pre, codeEl };
}

// Marked also returns a code token for an unterminated fence (e.g. an aborted reply).
function isClosedFence(code: Tokens.Code): boolean {
  const opening = /^ {0,3}(`{3,}|~{3,})/.exec(code.raw)?.[1];
  const closing = /\n {0,3}(`{3,}|~{3,})[ \t]*\n*$/.exec(code.raw)?.[1];
  return !!opening && !!closing?.startsWith(opening);
}

function createArtifactElement(html: string): HTMLElement {
  const { wrapper, head, pre, codeEl } = createCodeBlock(html, "artifact", false);
  pre.hidden = true;

  const frame = document.createElement("iframe");
  frame.title = "交互式预览";
  frame.sandbox.add("allow-scripts");
  frame.referrerPolicy = "no-referrer";
  frame.loading = "lazy";
  frame.srcdoc = `<!doctype html><meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="
  default-src 'none';
  script-src 'unsafe-inline' https://esm.sh https://cdn.jsdelivr.net;
  style-src 'unsafe-inline' https://cdn.jsdelivr.net;
  font-src data: https://cdn.jsdelivr.net;
  img-src data:; media-src data:;
  connect-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none';
">
${html}`;
  wrapper.appendChild(frame);

  const toggle = createCodeButton("源码");
  const fullscreen = createCodeButton("全屏");
  toggle.onclick = () => {
    pre.hidden = !pre.hidden;
    frame.hidden = !pre.hidden;
    toggle.textContent = pre.hidden ? "源码" : "预览";
    fullscreen.hidden = frame.hidden;
    if (!pre.hidden) highlightCodeElement(codeEl, html, "html");
  };
  head.insertBefore(toggle, head.lastChild);

  const download = createCodeButton("下载");
  download.onclick = () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    link.download = "artifact.html";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  head.appendChild(download);

  if (document.fullscreenEnabled) {
    fullscreen.onclick = () => void frame.requestFullscreen().catch(() => {});
    head.appendChild(fullscreen);
  }
  return wrapper;
}

function renderBlockToken(
  token: RenderBlockToken,
  isActiveStreamingBlock: boolean,
  allowHtml: boolean,
): HTMLElement {
  if (isMathToken(token)) {
    const wrapper = document.createElement("div");
    wrapper.className = "md-math-block";
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", "数学公式");
    renderMathInto(wrapper, token.text, true);
    return wrapper;
  }

  if (isSafeDetailsBlock(token)) {
    const details = document.createElement("details");
    details.className = "md-details";
    if (token.open) details.open = true;

    const summary = document.createElement("summary");
    summary.className = "md-details-summary";
    if (token.summaryHtml) {
      setSafeHtml(summary, token.summaryHtml);
    } else {
      summary.textContent = "展开详情";
    }

    const body = document.createElement("div");
    body.className = "md-details-body";
    for (let idx = 0; idx < token.bodyTokens.length; idx += 1) {
      const child = token.bodyTokens[idx];
      if (!child) continue;
      const childActive = isActiveStreamingBlock && idx === token.bodyTokens.length - 1;
      body.appendChild(renderBlockToken(child, childActive, allowHtml));
    }

    details.appendChild(summary);
    details.appendChild(body);
    return details;
  }

  switch (token.type) {
    case "heading": {
      const heading = token as Tokens.Heading;
      const depth = Math.min(6, Math.max(1, heading.depth));
      const el = document.createElement(`h${depth}`);
      renderInlineTokens(heading.tokens, el, allowHtml);
      return el;
    }
    case "paragraph": {
      const para = token as Tokens.Paragraph;
      const p = document.createElement("p");
      renderInlineTokens(para.tokens, p, allowHtml);
      return p;
    }
    case "text": {
      const textToken = token as Tokens.Text;
      const p = document.createElement("p");
      if (textToken.tokens && textToken.tokens.length > 0) {
        renderInlineTokens(textToken.tokens, p, allowHtml);
      } else {
        p.textContent = decodeHtmlEntities(textToken.text);
      }
      return p;
    }
    case "code": {
      const codeToken = token as Tokens.Code;
      return createCodeBlock(codeToken.text, codeToken.lang, !isActiveStreamingBlock).wrapper;
    }
    case "blockquote": {
      const quote = token as Tokens.Blockquote;
      const el = document.createElement("blockquote");
      const children = collectBlockTokens(quote.tokens, allowHtml);
      for (let idx = 0; idx < children.length; idx += 1) {
        const child = children[idx];
        if (!child) continue;
        el.appendChild(
          renderBlockToken(child, isActiveStreamingBlock && idx === children.length - 1, allowHtml),
        );
      }
      return el;
    }
    case "list": {
      const list = token as Tokens.List;
      let el: HTMLOListElement | HTMLUListElement;
      if (list.ordered) {
        const ol = document.createElement("ol");
        if (typeof list.start === "number" && list.start !== 1) {
          ol.start = list.start;
        }
        el = ol;
      } else {
        el = document.createElement("ul");
      }

      let hasTaskItems = false;
      for (let itemIdx = 0; itemIdx < list.items.length; itemIdx += 1) {
        const item = list.items[itemIdx];
        if (!item) continue;
        const li = document.createElement("li");

        if (item.task) {
          hasTaskItems = true;
          li.className = "md-task-item";
          const checkbox = document.createElement("input");
          checkbox.type = "checkbox";
          checkbox.disabled = true;
          checkbox.checked = Boolean(item.checked);
          checkbox.className = "md-task-checkbox";
          checkbox.setAttribute("aria-label", item.checked ? "已完成任务" : "未完成任务");
          li.appendChild(checkbox);
        }

        const itemChildren = collectBlockTokens(item.tokens, allowHtml);
        const itemActive = isActiveStreamingBlock && itemIdx === list.items.length - 1;
        if (!list.loose && itemChildren.length === 1 && itemChildren[0]?.type === "text") {
          const singleText = itemChildren[0] as Tokens.Text;
          if (singleText.tokens && singleText.tokens.length > 0) {
            renderInlineTokens(singleText.tokens, li, allowHtml);
          } else {
            li.appendChild(document.createTextNode(decodeHtmlEntities(singleText.text)));
          }
        } else {
          for (let cIdx = 0; cIdx < itemChildren.length; cIdx += 1) {
            const child = itemChildren[cIdx];
            if (!child) continue;
            if (!list.loose && child.type === "text") {
              const t = child as Tokens.Text;
              const span = document.createElement("span");
              if (t.tokens && t.tokens.length > 0) {
                renderInlineTokens(t.tokens, span, allowHtml);
              } else {
                span.textContent = decodeHtmlEntities(t.text);
              }
              li.appendChild(span);
            } else {
              li.appendChild(
                renderBlockToken(child, itemActive && cIdx === itemChildren.length - 1, allowHtml),
              );
            }
          }
        }

        el.appendChild(li);
      }

      if (hasTaskItems) {
        el.classList.add("md-task-list");
      }
      return el;
    }
    case "table": {
      const tableToken = token as Tokens.Table;
      const wrapper = document.createElement("div");
      wrapper.className = "md-table-wrap";
      wrapper.tabIndex = 0;
      wrapper.setAttribute("role", "region");
      wrapper.setAttribute("aria-label", "数据表格");

      const table = document.createElement("table");
      const thead = document.createElement("thead");
      const headRow = document.createElement("tr");

      for (let colIdx = 0; colIdx < tableToken.header.length; colIdx += 1) {
        const cell = tableToken.header[colIdx];
        if (!cell) continue;
        const th = document.createElement("th");
        th.scope = "col";
        const align = tableToken.align[colIdx];
        if (align) th.style.textAlign = align;
        renderInlineTokens(cell.tokens, th, allowHtml);
        headRow.appendChild(th);
      }
      thead.appendChild(headRow);
      table.appendChild(thead);

      if (tableToken.rows.length > 0) {
        const tbody = document.createElement("tbody");
        for (const row of tableToken.rows) {
          const tr = document.createElement("tr");
          for (let colIdx = 0; colIdx < row.length; colIdx += 1) {
            const cell = row[colIdx];
            if (!cell) continue;
            const td = document.createElement("td");
            const align = tableToken.align[colIdx];
            if (align) td.style.textAlign = align;
            renderInlineTokens(cell.tokens, td, allowHtml);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
      }

      wrapper.appendChild(table);
      return wrapper;
    }
    case "hr": {
      return document.createElement("hr");
    }
    case "html": {
      const htmlToken = token as Tokens.HTML;
      if (!allowHtml) {
        const p = document.createElement("p");
        p.textContent = htmlToken.raw;
        return p;
      }
      const box = document.createElement("div");
      box.className = "md-safe-html";
      setSafeHtml(box, htmlToken.raw);
      return box;
    }
    default: {
      const p = document.createElement("p");
      if ("raw" in token && typeof token.raw === "string") {
        p.textContent = token.raw;
      }
      return p;
    }
  }
}

interface RenderedBlockEntry {
  raw: string;
  type: string;
  lang: string;
  finalized: boolean;
  node: HTMLElement;
}

export interface MarkdownRenderOptions {
  readonly streaming: boolean;
  readonly allowHtml?: boolean;
  readonly scrollContainer?: HTMLElement | null;
}

/**
 * Incremental block-level Markdown renderer optimized for streaming LLM responses.
 * Unchanged leading blocks stay untouched in the DOM to preserve text selections,
 * scroll positions, and completed syntax highlights.
 */
export class MarkdownStreamRenderer {
  readonly #container: HTMLElement;
  readonly #onCommit: (() => void) | undefined;
  readonly #allowArtifacts: boolean;
  #entries: RenderedBlockEntry[] = [];
  #lastText = "";
  #lastStreaming = false;
  #lastAllowHtml = true;
  #pending: { text: string; options: MarkdownRenderOptions } | null = null;
  #rafId: number | null = null;

  constructor(container: HTMLElement, onCommit?: () => void, allowArtifacts = false) {
    this.#container = container;
    this.#onCommit = onCommit;
    this.#allowArtifacts = allowArtifacts;
  }

  update(text: string, options: MarkdownRenderOptions): void {
    const { streaming } = options;
    const allowHtml = options.allowHtml ?? true;

    if (
      this.#rafId === null &&
      text === this.#lastText &&
      streaming === this.#lastStreaming &&
      allowHtml === this.#lastAllowHtml
    ) {
      return;
    }

    if (streaming) {
      this.#pending = { text, options };
      if (this.#rafId === null) {
        this.#rafId = requestAnimationFrame(() => {
          this.#rafId = null;
          const pending = this.#pending;
          if (pending) {
            this.#pending = null;
            this.#commit(pending.text, pending.options);
            this.#onCommit?.();
          }
        });
      }
      return;
    }

    // Finalized or non-streaming render flushes immediately.
    if (this.#rafId !== null) {
      cancelAnimationFrame(this.#rafId);
      this.#rafId = null;
    }
    this.#pending = null;
    this.#commit(text, options);
  }

  clear(): void {
    if (this.#rafId !== null) {
      cancelAnimationFrame(this.#rafId);
      this.#rafId = null;
    }
    this.#pending = null;
    this.#lastText = "";
    this.#lastStreaming = false;
    this.#lastAllowHtml = true;
    this.#entries = [];
    this.#container.replaceChildren();
  }

  destroy(): void {
    if (this.#rafId !== null) {
      cancelAnimationFrame(this.#rafId);
      this.#rafId = null;
    }
    this.#pending = null;
    this.#entries = [];
  }

  #commit(text: string, options: MarkdownRenderOptions): void {
    const { streaming, allowHtml = true, scrollContainer } = options;
    const allowHtmlChanged = allowHtml !== this.#lastAllowHtml;
    if (text === this.#lastText && streaming === this.#lastStreaming && !allowHtmlChanged) return;
    this.#lastText = text;
    this.#lastStreaming = streaming;
    this.#lastAllowHtml = allowHtml;

    if (text.length === 0) {
      this.#entries = [];
      this.#container.replaceChildren();
      return;
    }

    if (allowHtmlChanged) {
      this.#entries = [];
      this.#container.replaceChildren();
    }

    const parser = allowHtml ? mdParser : mdPlainParser;
    const rawTokens = parser.lexer(text);
    const blocks = collectBlockTokens(rawTokens, allowHtml);
    updateWithBottomFollow(scrollContainer, () => this.#renderBlocks(blocks, streaming, allowHtml));
  }

  #renderBlocks(blocks: readonly RenderBlockToken[], streaming: boolean, allowHtml: boolean): void {
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (!block) continue;

      const code = block.type === "code" ? (block as Tokens.Code) : null;
      const lang = normalizeLang(code?.lang);
      const artifactSource = this.#allowArtifacts && allowHtml && code?.lang === "artifact";
      const artifact = artifactSource && isClosedFence(code);
      const isActiveStreamingBlock = streaming && i === blocks.length - 1 && !artifact;
      const finalized = !isActiveStreamingBlock;
      const type = artifact ? "artifact" : block.type;
      const raw = artifact ? code.text : block.raw;
      const prev = this.#entries[i];

      if (prev && prev.type === type && prev.raw === raw) {
        // Block content unchanged. If it just transitioned from streaming -> finalized,
        // trigger deferred Shiki highlight in-place for code blocks.
        if (!prev.finalized && finalized) {
          prev.finalized = true;
          if (code) {
            const codeEl = prev.node.querySelector<HTMLElement>("[data-md-code]");
            if (codeEl && lang) {
              highlightCodeElement(codeEl, code.text, lang);
            }
          }
        }
        continue;
      }

      // Fast path for a growing streaming code block: update <code> text in-place
      // so the wrapper, copy button, and horizontal scroll position remain stable.
      if (code && !artifact && prev?.type === "code" && prev.lang === lang) {
        const codeEl = prev.node.querySelector<HTMLElement>("[data-md-code]");
        if (codeEl) {
          const pre = artifactSource && !prev.finalized ? codeEl.parentElement : null;
          prev.raw = block.raw;
          prev.finalized = finalized;
          updateWithBottomFollow(pre, () => {
            if (finalized && lang) {
              highlightCodeElement(codeEl, code.text, lang);
            } else if (codeEl.textContent !== code.text) {
              codeEl.dataset.highlighted = "false";
              codeEl.dataset.highlightSig = "";
              codeEl.textContent = code.text;
            }
          });
          continue;
        }
      }

      const nextNode = artifact
        ? createArtifactElement(code.text)
        : renderBlockToken(block, isActiveStreamingBlock, allowHtml);
      const nextEntry: RenderedBlockEntry = {
        raw,
        type,
        lang,
        finalized,
        node: nextNode,
      };

      if (prev) {
        prev.node.replaceWith(nextNode);
        this.#entries[i] = nextEntry;
      } else {
        this.#container.appendChild(nextNode);
        this.#entries.push(nextEntry);
      }
      if (artifactSource && isActiveStreamingBlock) {
        const pre = nextNode.querySelector("pre");
        if (pre) pre.scrollTop = pre.scrollHeight;
      }
    }

    // Remove any trailing old blocks if content shrank.
    while (this.#entries.length > blocks.length) {
      const removed = this.#entries.pop();
      removed?.node.remove();
    }
  }
}
