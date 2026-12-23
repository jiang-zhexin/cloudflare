import { McpServer } from "@modelcontextprotocol/server";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import * as v from "valibot";

import { SEARCH_COUNT_DEFAULT, SEARCH_COUNT_MAX, SEARCH_TEXT_MAX_LENGTH } from "@/data/deepseek.ts";

// https://api-docs.deepseek.com/api/search/ — maxLength counts UTF-16 units locally.
const searchText = v.pipe(v.string(), v.minLength(1), v.maxLength(SEARCH_TEXT_MAX_LENGTH));
const searchInput = v.object({
  query: v.pipe(
    searchText,
    v.description(
      "Supports site:, -site:, excluded terms, quoted phrases, lang:, after: and before:. Cannot be all whitespace.",
    ),
  ),
  count: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(SEARCH_COUNT_MAX)),
    SEARCH_COUNT_DEFAULT,
  ),
  ori_question: v.nullish(
    v.pipe(searchText, v.description("Original question that triggered the search.")),
  ),
  localization: v.optional(v.pipe(v.string(), v.description("IP address for localized results."))),
  need_content: v.optional(
    v.pipe(v.boolean(), v.description("Include page content when available.")),
    false,
  ),
});
const searchOutput = v.object({
  results: v.array(
    v.object({
      rerank_score: v.number(),
      title: v.string(),
      url: v.string(),
      snippet: v.string(),
      summary: v.string(),
      content: v.string(),
      site_name: v.nullable(v.string()),
      site_icon: v.nullable(v.string()),
      date: v.nullable(v.string()),
      authority: v.pipe(v.number(), v.integer()),
    }),
  ),
});
// https://api-docs.deepseek.com/api/fetch/
const fetchInput = v.object({ url: v.pipe(v.string(), v.url(), v.maxLength(8192)) });
const fetchOutput = v.object({ title: v.string(), content: v.string() });
const annotations = { readOnlyHint: true, openWorldHint: true };

export function createDeepSeekServer(apiKey: string, signal: AbortSignal) {
  const server = new McpServer({ name: "deepseek", version: "1.0.0" });

  async function request(path: "search" | "fetch", input: unknown) {
    const response = await fetch(`https://api.deepseek.com/v1/tools/${path}`, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    }).catch(() => {
      throw new Error("DeepSeek request failed or timed out.");
    });
    if (!response.ok) throw new Error(`DeepSeek ${path} failed (HTTP ${response.status}).`);
    return response.json().catch(() => {
      throw new Error("Invalid DeepSeek response.");
    });
  }

  server.registerTool(
    "web-search",
    {
      title: "DeepSeek Web Search",
      description: "Search web pages and return ranked results with summaries.",
      annotations,
      inputSchema: toStandardJsonSchema(searchInput),
      outputSchema: toStandardJsonSchema(searchOutput),
    },
    async (input) => {
      const data = v.parse(searchOutput, await request("search", input));
      const text = data.results
        .map((r, i) =>
          [`${i + 1}. ${r.title}`, r.url, r.date, r.summary || r.snippet, r.content]
            .filter(Boolean)
            .join("\n"),
        )
        .join("\n\n");
      return {
        content: [{ type: "text", text: text || "No results found." }],
        structuredContent: data,
      };
    },
  );

  server.registerTool(
    "web-fetch",
    {
      title: "DeepSeek Web Fetch",
      description: "Extract a public HTTP(S) web page as Markdown.",
      annotations,
      inputSchema: toStandardJsonSchema(fetchInput),
      outputSchema: toStandardJsonSchema(fetchOutput),
    },
    async (input) => {
      const data = v.parse(fetchOutput, await request("fetch", input));
      return {
        content: [{ type: "text", text: `${data.title}\n\n${data.content}` }],
        structuredContent: data,
      };
    },
  );
  return server;
}
