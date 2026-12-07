import type { JsonValue } from "@earendil-works/chord/json";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { bool, int, lit, map, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";

import { createScheduleTool, type createScheduleRuntimeExtension } from "./schedule.ts";
import { withToolPrompt } from "./system-prompt.ts";

export type BuiltinToolExposure = "direct" | "codemode";

export interface BuiltinToolConfig {
  readonly enabled: boolean;
  readonly exposure: BuiltinToolExposure;
}

export type BuiltinToolSettingsMap = Readonly<Record<string, BuiltinToolConfig>>;

export const BUILTIN_TOOL_IDS = ["fetch", "schedule"] as const;
export type BuiltinToolId = (typeof BUILTIN_TOOL_IDS)[number];

export interface BuiltinToolCatalogItem {
  readonly id: BuiltinToolId;
  readonly name: string;
  readonly description: string;
  readonly defaultEnabled: boolean;
  readonly defaultExposure: BuiltinToolExposure;
}

export const BUILTIN_EXTENSION_PREFIX = "builtin:";

export const BUILTIN_TOOLS_CATALOG: readonly BuiltinToolCatalogItem[] = [
  {
    id: "fetch",
    name: "fetch",
    description: "Fetch API 工具。",
    defaultEnabled: true,
    defaultExposure: "direct",
  },
  {
    id: "schedule",
    name: "schedule",
    description: "定时唤醒工作流的工具。",
    defaultEnabled: true,
    defaultExposure: "direct",
  },
];

const BUILTIN_TOOL_BY_ID = new Map<BuiltinToolId, BuiltinToolCatalogItem>(
  BUILTIN_TOOLS_CATALOG.map((item) => [item.id, item]),
);

const FETCH_TIMEOUT_MS = 15_000;

const SUPPORTED_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const TEXT_APPLICATION_MIME_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/xhtml+xml",
  "application/javascript",
  "application/ecmascript",
  "application/x-www-form-urlencoded",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/graphql",
  "application/sql",
]);

export function isBuiltinToolId(id: string): id is BuiltinToolId {
  return BUILTIN_TOOL_BY_ID.has(id as BuiltinToolId);
}

export function isBuiltinToolExposure(value: unknown): value is BuiltinToolExposure {
  return value === "direct" || value === "codemode";
}

export function defaultBuiltinToolConfig(id: BuiltinToolId): BuiltinToolConfig {
  const item = BUILTIN_TOOL_BY_ID.get(id);
  if (item === undefined) {
    return { enabled: false, exposure: "direct" };
  }
  return { enabled: item.defaultEnabled, exposure: item.defaultExposure };
}

export function resolveBuiltinToolConfig(
  id: BuiltinToolId,
  overrides?: BuiltinToolSettingsMap,
): BuiltinToolConfig {
  const override = overrides?.[id];
  const defaults = defaultBuiltinToolConfig(id);
  if (override === undefined) return defaults;
  return {
    enabled: typeof override.enabled === "boolean" ? override.enabled : defaults.enabled,
    exposure: isBuiltinToolExposure(override.exposure) ? override.exposure : defaults.exposure,
  };
}

export function resolveAllBuiltinToolSettings(
  overrides?: BuiltinToolSettingsMap,
): Record<BuiltinToolId, BuiltinToolConfig> {
  const resolved = {} as Record<BuiltinToolId, BuiltinToolConfig>;
  for (const item of BUILTIN_TOOLS_CATALOG) {
    resolved[item.id] = resolveBuiltinToolConfig(item.id, overrides);
  }
  return resolved;
}

/**
 * Normalize stored built-in tool overrides into a sparse map containing only valid IDs
 * whose values differ from defaults. Returns `undefined` when all tools match defaults.
 */
export function normalizeBuiltinToolOverrides(
  raw: Readonly<Record<string, Partial<BuiltinToolConfig>>> | undefined,
): BuiltinToolSettingsMap | undefined {
  if (raw === undefined) return undefined;
  const normalized: Record<string, BuiltinToolConfig> = {};
  for (const item of BUILTIN_TOOLS_CATALOG) {
    const entry = raw[item.id];
    if (entry === undefined) continue;
    const enabled = typeof entry.enabled === "boolean" ? entry.enabled : item.defaultEnabled;
    const exposure = isBuiltinToolExposure(entry.exposure) ? entry.exposure : item.defaultExposure;
    if (enabled !== item.defaultEnabled || exposure !== item.defaultExposure) {
      normalized[item.id] = { enabled, exposure };
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function buildBuiltinExtensionName(id: BuiltinToolId): string {
  return `${BUILTIN_EXTENSION_PREFIX}${id}`;
}

function callersForExposure(exposure: BuiltinToolExposure): readonly ("model" | "tools")[] {
  return exposure === "direct" ? ["model", "tools"] : ["tools"];
}

// --- fetch tool ---

const fetchParameters = obj(
  {
    url: str({ description: "The URL to fetch." }),
    method: opt(str({ description: "HTTP request method (default: GET)." })),
    headers: opt(map(str(), { description: "Optional HTTP request headers." })),
    body: opt(str({ description: "Optional request body string." })),
    redirect: opt(
      oneOf(["follow", "error", "manual"], {
        description: "How redirects are handled (default: follow).",
      }),
    ),
  },
  { open: true },
);

const fetchImageSchema = obj({
  type: lit("image"),
  data: str(),
  mimeType: str(),
});

const fetchStructuredOutputSchema = obj({
  ok: bool(),
  status: int(),
  statusText: str(),
  url: str(),
  redirected: bool(),
  headers: map(str()),
  body: opt(union([str(), fetchImageSchema])),
});

function parseMimeType(contentType: string | null): string {
  if (!contentType) return "";
  return (contentType.split(";")[0] ?? "").trim().toLowerCase();
}

function isHtmlMimeType(mimeType: string): boolean {
  return mimeType === "text/html" || mimeType === "application/xhtml+xml";
}

function isTextMimeType(mimeType: string): boolean {
  if (mimeType.startsWith("text/")) return true;
  if (mimeType === "image/svg+xml") return true;
  if (TEXT_APPLICATION_MIME_TYPES.has(mimeType)) return true;
  if (mimeType.endsWith("+json") || mimeType.endsWith("+xml")) return true;
  return false;
}

function looksLikeText(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.length, 512);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return false;
  }
  return true;
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function normalizeExtractedText(parts: readonly string[]): string {
  const decoded = decodeHtmlEntities(parts.join(""));
  const lines = decoded
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim());

  const collapsed: string[] = [];
  let blankStreak = 0;
  for (const line of lines) {
    if (line.length === 0) {
      blankStreak++;
      if (blankStreak === 1 && collapsed.length > 0) {
        collapsed.push("");
      }
    } else {
      blankStreak = 0;
      collapsed.push(line);
    }
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === "") {
    collapsed.pop();
  }
  return collapsed.join("\n");
}

const HTML_NAMESPACE_URI = "http://www.w3.org/1999/xhtml";

const VOID_HTML_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const SKIP_HTML_TAGS = new Set([
  "head",
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
]);

const CHROME_HTML_TAGS = new Set(["nav", "header", "footer", "aside"]);
const CHROME_ARIA_ROLES = new Set(["navigation", "banner", "contentinfo"]);
const MAIN_HTML_TAGS = new Set(["main", "article"]);

const BLOCK_HTML_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "header",
  "footer",
  "nav",
  "aside",
  "blockquote",
  "pre",
  "li",
  "ul",
  "ol",
  "tr",
  "dt",
  "dd",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "figcaption",
  "figure",
]);

const EXTRACTED_ELEMENT_SELECTOR = [
  "title",
  "head",
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
  "nav",
  "header",
  "footer",
  "aside",
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '[aria-hidden="true"]',
  "main",
  "article",
  '[role="main"]',
  "p",
  "div",
  "section",
  "blockquote",
  "pre",
  "li",
  "ul",
  "ol",
  "tr",
  "dt",
  "dd",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "figcaption",
  "figure",
  "td",
  "th",
  "br",
  "hr",
].join(", ");

async function extractHtmlMainContent(response: Response): Promise<string> {
  const titleParts: string[] = [];
  const bodyParts: string[] = [];
  const cleanBodyParts: string[] = [];
  const mainParts: string[] = [];

  let titleDepth = 0;
  let skipDepth = 0;
  let chromeDepth = 0;
  let mainDepth = 0;

  const pushToActive = (text: string): void => {
    if (skipDepth > 0) return;
    bodyParts.push(text);
    if (chromeDepth === 0) {
      cleanBodyParts.push(text);
      if (mainDepth > 0) {
        mainParts.push(text);
      }
    }
  };

  // Use a single element handler because Cloudflare's HTMLRewriter.Element.onEndTag()
  // replaces any previously registered end-tag callback on the same element.
  const rewriter = new HTMLRewriter()
    .on(EXTRACTED_ELEMENT_SELECTOR, {
      element(el) {
        const tag = el.tagName.toLowerCase();

        if (tag === "br" || tag === "hr") {
          pushToActive("\n");
          return;
        }
        if (el.namespaceURI === HTML_NAMESPACE_URI && VOID_HTML_ELEMENTS.has(tag)) {
          return;
        }
        if (tag === "td" || tag === "th") {
          pushToActive(" ");
        }

        const isTitle = tag === "title";
        const isSkip = SKIP_HTML_TAGS.has(tag);
        const role = el.getAttribute("role")?.toLowerCase();
        const isChrome =
          CHROME_HTML_TAGS.has(tag) ||
          (role !== undefined && CHROME_ARIA_ROLES.has(role)) ||
          el.getAttribute("aria-hidden") === "true";
        const isMain = MAIN_HTML_TAGS.has(tag) || role === "main";
        const isBlock = BLOCK_HTML_TAGS.has(tag);

        if (isBlock) {
          pushToActive("\n");
        }

        if (!isTitle && !isSkip && !isChrome && !isMain && !isBlock) {
          return;
        }

        const onEnd = (): void => {
          if (isBlock) pushToActive("\n");
          if (isTitle) titleDepth = Math.max(0, titleDepth - 1);
          if (isSkip) skipDepth = Math.max(0, skipDepth - 1);
          if (isChrome) chromeDepth = Math.max(0, chromeDepth - 1);
          if (isMain) mainDepth = Math.max(0, mainDepth - 1);
        };

        try {
          el.onEndTag(onEnd);
        } catch (error) {
          // workerd's Element does not expose selfClosing/canHaveContent; self-closing
          // foreign elements (e.g. <svg/>, <path aria-hidden="true"/>) have no end tag.
          if (
            el.namespaceURI !== HTML_NAMESPACE_URI &&
            error instanceof Error &&
            error.message.includes("No end tag")
          ) {
            return;
          }
          throw error;
        }

        if (isTitle) titleDepth++;
        if (isSkip) skipDepth++;
        if (isChrome) chromeDepth++;
        if (isMain) mainDepth++;
      },
    })
    .onDocument({
      text(chunk) {
        if (titleDepth > 0) {
          titleParts.push(chunk.text);
          return;
        }
        pushToActive(chunk.text);
      },
    });

  await rewriter.transform(response).arrayBuffer();

  const title = normalizeExtractedText(titleParts).replace(/\n+/g, " ").trim();
  const mainText = normalizeExtractedText(mainParts);
  const cleanBodyText = normalizeExtractedText(cleanBodyParts);
  const bodyText = normalizeExtractedText(bodyParts);

  const selected =
    mainText.length >= 120 || (mainText.length > 0 && cleanBodyText.length < 240)
      ? mainText
      : cleanBodyText.length >= 80 || (cleanBodyText.length > 0 && bodyText.length < 160)
        ? cleanBodyText
        : bodyText;

  if (title.length > 0 && selected.length > 0 && !selected.startsWith(title)) {
    return `# ${title}\n\n${selected}`;
  }
  return selected || (title.length > 0 ? `# ${title}` : "");
}

function formatStatusLine(meta: {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly contentType: string;
}): string {
  const statusPart = meta.statusText ? `${meta.status} ${meta.statusText}` : String(meta.status);
  const lines = [`HTTP ${statusPart}`, `URL: ${meta.url}`];
  if (meta.contentType) {
    lines.push(`Content-Type: ${meta.contentType}`);
  }
  return lines.join("\n");
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

export function createFetchTool(exposure: BuiltinToolExposure) {
  return withToolPrompt(
    defineTool({
      name: "fetch",
      description:
        "Perform an HTTP request using the Fetch API (15s timeout). Returns text responses (with HTML main content extracted) or supported images directly. When fetching web pages or documentation, it is recommended to include the `Accept: text/markdown` header so servers supporting Markdown content negotiation return cleaner output.",
      parameters: fetchParameters,
      structuredOutputSchema: fetchStructuredOutputSchema,
      callers: callersForExposure(exposure),
      execute: async (args, _api, context): Promise<ToolExecutionResult> => {
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(args.url);
        } catch {
          return {
            output: [{ type: "text", text: `Invalid URL: ${args.url}` }],
            isError: true,
          };
        }

        const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
        const signal = context.abortSignal
          ? AbortSignal.any([context.abortSignal, timeoutSignal])
          : timeoutSignal;

        const init: RequestInit = {
          signal,
          ...(args.method === undefined ? {} : { method: args.method }),
          ...(args.headers === undefined ? {} : { headers: args.headers }),
          ...(args.body === undefined ? {} : { body: args.body }),
          ...(args.redirect === undefined ? {} : { redirect: args.redirect }),
        };

        let response: Response;
        try {
          response = await fetch(parsedUrl.toString(), init);
        } catch (error) {
          const message =
            timeoutSignal.aborted && !context.abortSignal?.aborted
              ? `Fetch timed out after ${FETCH_TIMEOUT_MS / 1000}s`
              : error instanceof Error
                ? error.message
                : String(error);
          return {
            output: [{ type: "text", text: `Fetch failed: ${message}` }],
            isError: true,
          };
        }

        const headers = headersToRecord(response.headers);
        const finalUrl = response.url || parsedUrl.toString();
        const contentTypeHeader = response.headers.get("content-type") ?? "";
        const mimeType = parseMimeType(contentTypeHeader);

        const baseMeta = {
          ok: response.ok,
          status: response.status,
          statusText: response.statusText,
          url: finalUrl,
          redirected: response.redirected,
          headers,
        };
        const statusHeader = formatStatusLine({
          status: response.status,
          statusText: response.statusText,
          url: finalUrl,
          contentType: contentTypeHeader,
        });

        const details: JsonValue = {
          status: response.status,
          url: finalUrl,
          ...(mimeType ? { contentType: mimeType } : {}),
        };

        if (SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
          const bytes = new Uint8Array(await response.arrayBuffer());
          const imageBlock = {
            type: "image" as const,
            data: bytesToBase64(bytes),
            mimeType,
          };
          return {
            output: [{ type: "text", text: statusHeader }, imageBlock],
            structuredOutput: {
              ...baseMeta,
              body: imageBlock,
            },
            details,
          };
        }

        if (isHtmlMimeType(mimeType)) {
          const extracted = await extractHtmlMainContent(response);
          const outputText = extracted ? `${statusHeader}\n\n${extracted}` : statusHeader;
          return {
            output: [{ type: "text", text: outputText }],
            structuredOutput: {
              ...baseMeta,
              body: extracted,
            },
            details,
          };
        }

        if (isTextMimeType(mimeType) || mimeType === "") {
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (mimeType === "" && bytes.byteLength > 0 && !looksLikeText(bytes)) {
            const note = `[Binary response omitted (${bytes.byteLength} bytes)]`;
            return {
              output: [{ type: "text", text: `${statusHeader}\n\n${note}` }],
              structuredOutput: baseMeta,
              details,
            };
          }

          const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
          const outputText = decoded ? `${statusHeader}\n\n${decoded}` : statusHeader;
          return {
            output: [{ type: "text", text: outputText }],
            structuredOutput: {
              ...baseMeta,
              body: decoded,
            },
            details,
          };
        }

        await response.body?.cancel().catch(() => undefined);
        const contentLength = response.headers.get("content-length");
        const sizeInfo = contentLength ? `, ${contentLength} bytes` : "";
        const note = `[Binary response omitted: ${mimeType}${sizeInfo}]`;
        return {
          output: [{ type: "text", text: `${statusHeader}\n\n${note}` }],
          structuredOutput: baseMeta,
          details,
        };
      },
    }),
    {
      snippet: "Fetch web pages, APIs, or images over HTTP(S)",
    },
  );
}

export interface ProjectBuiltinExtensionDeps {
  readonly schedule?: {
    readonly sandbox: CodemodeSandboxBase;
    readonly runnerTask: ReturnType<typeof createScheduleRuntimeExtension>["runnerTask"];
  };
}

export function buildProjectBuiltinExtensions(
  overrides?: BuiltinToolSettingsMap,
  deps?: ProjectBuiltinExtensionDeps,
): readonly Extension[] {
  const extensions: Extension[] = [];
  for (const item of BUILTIN_TOOLS_CATALOG) {
    const config = resolveBuiltinToolConfig(item.id, overrides);
    if (!config.enabled) continue;

    switch (item.id) {
      case "fetch":
        extensions.push(
          defineExtension({
            name: buildBuiltinExtensionName(item.id),
            tools: [createFetchTool(config.exposure)],
          }),
        );
        break;
      case "schedule":
        if (deps?.schedule !== undefined) {
          extensions.push(
            defineExtension({
              name: buildBuiltinExtensionName(item.id),
              tools: [
                createScheduleTool({
                  exposure: config.exposure,
                  sandbox: deps.schedule.sandbox,
                  runnerTask: deps.schedule.runnerTask,
                }),
              ],
            }),
          );
        }
        break;
    }
  }
  return extensions;
}
