export interface FormattedError {
  readonly summary: string;
  readonly detail?: string;
}

const MAX_INLINE_CHARS = 280;
const MAX_INLINE_LINES = 4;
const MAX_SUMMARY_CHARS = 320;
const MAX_BANNER_CHARS = 180;

const HTML_MARKER_RE = /<!doctype\s+html\b|<html\b/i;
const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TD",
  "TH",
  "TR",
  "UL",
]);

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function extractLinesFromHtml(html: string): string[] {
  if (typeof DOMParser === "undefined") {
    const stripped = html
      .replace(/<(style|script|svg|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " ");
    const collapsed = collapseSpaces(stripped);
    return collapsed.length > 0 ? [collapsed] : [];
  }

  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const node of doc.querySelectorAll("style, script, svg, noscript, template, link, meta")) {
    node.remove();
  }

  const lines: string[] = [];
  let buffer = "";

  const flush = () => {
    const cleaned = collapseSpaces(buffer);
    buffer = "";
    if (cleaned.length > 0 && lines.at(-1) !== cleaned) {
      lines.push(cleaned);
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const chunk = node.textContent ?? "";
      if (chunk.length > 0) {
        buffer += chunk;
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName.toUpperCase();

    if (tag === "BR") {
      flush();
      return;
    }

    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) flush();
    for (const child of el.childNodes) {
      walk(child);
    }
    if (isBlock) flush();
  };

  if (doc.body) {
    walk(doc.body);
    flush();
  }

  const title = collapseSpaces(doc.title);
  if (title.length > 0 && !lines.some((line) => line.toLowerCase().includes(title.toLowerCase()))) {
    lines.unshift(title);
  }

  return lines;
}

function tryFormatHtmlError(trimmed: string): FormattedError | null {
  const match = HTML_MARKER_RE.exec(trimmed);
  if (!match || match.index === undefined) return null;

  const prefix = collapseSpaces(trimmed.slice(0, match.index)).replace(/[:：\-\s]+$/, "");
  const htmlPart = trimmed.slice(match.index);
  const lines = extractLinesFromHtml(htmlPart);

  const parts: string[] = [];
  if (prefix.length > 0) parts.push(prefix);
  if (lines.length > 0) {
    parts.push(...lines.slice(0, 4));
  } else {
    parts.push("上游服务返回了 HTML 错误页面");
  }

  return {
    summary: truncateText(parts.join("\n"), MAX_SUMMARY_CHARS),
    detail: trimmed,
  };
}

function readStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function tryFormatJsonError(trimmed: string): FormattedError | null {
  const braceIdx = trimmed.indexOf("{");
  if (braceIdx === -1 || braceIdx > 80) return null;
  if (braceIdx > 0 && trimmed.slice(0, braceIdx).includes("\n")) return null;

  const prefix = collapseSpaces(trimmed.slice(0, braceIdx)).replace(/[:：\-\s]+$/, "");
  const candidate = trimmed.slice(braceIdx);

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  let message: string | undefined;
  let code: string | undefined;

  const nestedError = record["error"];
  if (typeof nestedError === "string" && nestedError.trim().length > 0) {
    message = nestedError.trim();
  } else if (
    typeof nestedError === "object" &&
    nestedError !== null &&
    !Array.isArray(nestedError)
  ) {
    const errRecord = nestedError as Record<string, unknown>;
    message =
      readStringField(errRecord, "message") ??
      readStringField(errRecord, "detail") ??
      readStringField(errRecord, "type");
    code = readStringField(errRecord, "code") ?? readStringField(errRecord, "type");
  }

  message ??=
    readStringField(record, "message") ??
    readStringField(record, "detail") ??
    readStringField(record, "error_description");
  code ??= readStringField(record, "code");

  if (!message) return null;

  const codeSuffix =
    code && !message.toLowerCase().includes(code.toLowerCase()) ? ` (${code})` : "";
  const combined = `${prefix ? `${prefix}: ` : ""}${message}${codeSuffix}`;

  return {
    summary: truncateText(combined, MAX_SUMMARY_CHARS),
    detail: trimmed,
  };
}

export function formatErrorMessage(raw: string): FormattedError {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { summary: "请求失败" };
  }

  const htmlFormatted = tryFormatHtmlError(trimmed);
  if (htmlFormatted !== null) return htmlFormatted;

  const jsonFormatted = tryFormatJsonError(trimmed);
  if (jsonFormatted !== null) return jsonFormatted;

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (trimmed.length <= MAX_INLINE_CHARS && lines.length <= MAX_INLINE_LINES) {
    return { summary: trimmed };
  }

  const firstLines = lines.slice(0, 2).join("\n");
  return {
    summary: truncateText(firstLines || trimmed, MAX_SUMMARY_CHARS),
    detail: trimmed,
  };
}

export function formatBannerError(raw: string): string {
  const { summary } = formatErrorMessage(raw);
  const singleLine = summary
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(" · ");
  return truncateText(singleLine, MAX_BANNER_CHARS);
}

const RUN_FAILURE_LABELS: Readonly<Record<string, string>> = {
  model_error: "模型调用失败",
  no_model: "未配置可用模型",
  interrupted: "模型请求中断",
  faulted: "任务执行异常",
  orphaned: "任务状态失效",
  restart_limit: "重试次数已达上限",
  turn_limit: "已达到最大调用轮次",
  reset: "会话已重置",
};

export function formatRunFailureBanner(reason: string, detail?: string): string {
  const label = RUN_FAILURE_LABELS[reason] ?? `运行失败（${reason}）`;
  if (!detail || detail.trim().length === 0) return label;
  return `${label}：${formatBannerError(detail)}`;
}
