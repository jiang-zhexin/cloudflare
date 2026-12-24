import { defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { bool, int, lit, map, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import { env } from "cloudflare:workers";

import { withToolPrompt } from "@/server/agent/system-prompt.ts";
import type { BuiltinToolExposure } from "@/shared/builtin-tools.ts";
import { isSupportedPromptImageMimeType } from "@/shared/protocol.ts";

import { callersForExposure } from "./shared.ts";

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
    responseType: opt(
      oneOf(["raw", "markdown"], {
        description:
          "Convert supported documents to Markdown (default) or use raw for the original text or Base64 binary. Unsupported formats use raw. Supported images are always returned directly.",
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
  bodyType: oneOf(["text", "markdown", "base64", "image"]),
  body: union([str(), fetchImageSchema]),
});

type FetchBody =
  | { bodyType: "text" | "markdown" | "base64"; body: string }
  | { bodyType: "image"; body: { type: "image"; data: string; mimeType: string } };

// https://mimesniff.spec.whatwg.org/#binary-data-byte
function isBinaryDataByte(byte: number): boolean {
  return (
    byte <= 0x08 ||
    byte === 0x0b ||
    (byte >= 0x0e && byte <= 0x1a) ||
    (byte >= 0x1c && byte <= 0x1f)
  );
}

let markdownExtensions: Map<string, string> | undefined;

async function markdownExtension(mimeType: string): Promise<string | undefined> {
  if (!markdownExtensions) {
    const formats = await env.AI.toMarkdown().supported();
    markdownExtensions = new Map(
      formats.map((format) => [format.mimeType.toLowerCase(), format.extension]),
    );
  }
  return markdownExtensions.get(mimeType);
}

async function readBody(
  bytes: Uint8Array<ArrayBuffer>,
  mimeType: string,
  url: string,
  responseType: "raw" | "markdown",
): Promise<FetchBody> {
  if (bytes.length === 0) return { bodyType: "text", body: "" };

  if (isSupportedPromptImageMimeType(mimeType)) {
    return { bodyType: "image", body: { type: "image", data: bytes.toBase64(), mimeType } };
  }

  if (responseType === "markdown" && mimeType && !mimeType.startsWith("image/")) {
    const extension = await markdownExtension(mimeType);
    if (extension) {
      const result = await env.AI.toMarkdown(
        {
          name: `document${extension.startsWith(".") ? "" : "."}${extension}`,
          blob: new Blob([bytes], { type: mimeType }),
        },
        { conversionOptions: { html: { hostname: url } } },
      );
      if (result.format === "error") {
        throw new Error(`Markdown conversion failed: ${result.error}`);
      }
      return { bodyType: result.format, body: result.data };
    }
  }

  return bytes.some(isBinaryDataByte)
    ? { bodyType: "base64", body: bytes.toBase64() }
    : { bodyType: "text", body: new TextDecoder().decode(bytes) };
}

function fetchError(message: string): ToolExecutionResult {
  return { output: [{ type: "text", text: message }], isError: true };
}

export function createFetchTool(exposure: BuiltinToolExposure) {
  return withToolPrompt(
    defineTool({
      name: "fetch",
      description:
        "Perform an HTTP request. When fetching web pages or documentation, include the `Accept: text/markdown` header so servers that support content negotiation can return Markdown directly. Otherwise, supported documents are converted to Markdown by default. Check bodyType for the actual body representation: markdown, text, base64, or image.",
      parameters: fetchParameters,
      structuredOutputSchema: fetchStructuredOutputSchema,
      callers: callersForExposure(exposure),
      execute: async (args, _api, context): Promise<ToolExecutionResult> => {
        const parsedUrl = URL.parse(args.url);
        if (!parsedUrl) return fetchError(`Invalid URL: ${args.url}`);

        let response: Response;
        let bytes: Uint8Array<ArrayBuffer>;
        try {
          response = await env.GATEWAY.fetch(parsedUrl, {
            signal: context.abortSignal,
            method: args.method,
            headers: args.headers,
            body: args.body,
            redirect: args.redirect,
          });
          bytes = new Uint8Array(await response.arrayBuffer());
        } catch (error) {
          return fetchError(
            `Fetch failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        const url = response.url || parsedUrl.href;
        const contentType = response.headers.get("content-type") ?? "";
        const mimeType = (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
        let content: FetchBody;
        try {
          content = await readBody(bytes, mimeType, url, args.responseType ?? "markdown");
          context.abortSignal?.throwIfAborted();
        } catch (error) {
          return fetchError(error instanceof Error ? error.message : String(error));
        }

        const { status, statusText, ok, redirected } = response;
        const lines = [`HTTP ${status} ${statusText}`.trimEnd(), `URL: ${url}`];
        if (contentType) lines.push(`Content-Type: ${contentType}`);
        if (content.bodyType === "base64") {
          lines.push(
            "",
            `[Binary response: ${mimeType || "unknown MIME type"}, ${bytes.byteLength} bytes]`,
          );
        } else if (content.bodyType !== "image" && content.body) {
          lines.push("", content.body);
        }

        const summary = { type: "text" as const, text: lines.join("\n") };
        return {
          output: content.bodyType === "image" ? [summary, content.body] : [summary],
          structuredOutput: {
            ok,
            status,
            statusText,
            url,
            redirected,
            headers: Object.fromEntries(response.headers),
            ...content,
          },
          details: {
            status,
            url,
            ...(mimeType ? { contentType: mimeType } : {}),
            bodyType: content.bodyType,
            byteLength: bytes.byteLength,
          },
        };
      },
    }),
    { snippet: "Fetch web pages, documents, APIs, images, or binary data over HTTP(S)" },
  );
}
