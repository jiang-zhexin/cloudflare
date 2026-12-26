import { createHash } from "node:crypto";

import { awaitWithContext } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
  defineTool,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolNamespace,
} from "@earendil-works/pi-durable";
import {
  type CallToolResult,
  createMcpResultSchema,
  createMcpToolName,
  limitMcpContent,
  mcpNamespace,
  mcpServerSummary,
  normalizeMcpInputSchema,
  toMcpModelContent,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";

import type { McpCatalog } from "./session.ts";

export const MCP_EXTENSION_PREFIX = "mcp:";
// Pi Roam's code-mode-tools.ts keeps the namespace summary on a single prompt line.
const MAX_SUMMARY_CHARS = 250;

function sanitizeIdentifierSegment(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      // Keep the existing project username budget; never cut at a trailing separator.
      .slice(0, 32)
      .replace(/_$/, "")
  );
}

/**
 * Derive `userSlug` from the user's display name (matching the `[username]` prefix seen by models),
 * falling back to the email local-part or user ID when the display name has no ASCII characters.
 */
export function toMcpUserSlug(username: string, email: string, userId: string): string {
  const fromName = sanitizeIdentifierSegment(username);
  if (fromName.length > 0) return fromName;

  const emailLocal = email.split("@")[0] ?? "";
  const fromEmail = sanitizeIdentifierSegment(emailLocal);
  if (fromEmail.length > 0) return fromEmail;

  const fromId = sanitizeIdentifierSegment(userId).slice(0, 8);
  return fromId.length > 0 ? `u_${fromId}` : "user";
}

// pi-mcp shortens long tool names to 64 characters, including a 9-character hash suffix.
// Keep the full mcp__<part>__ and at least one tool character, including for old grants.
const MAX_ALIAS = 64 - 9 - "mcp____".length - 1;
function hashedPart(raw: string, limit: number): string {
  const suffix = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  const stem = raw
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_/, "")
    .slice(0, limit - suffix.length - 1)
    .replace(/_$/, "");
  return stem ? `${stem}_${suffix}` : suffix;
}

export function namespacePart(alias: string): string {
  const plain = alias.replace(/-/g, "_");
  // Preserve the original hash input of existing pi-mcp tool names when possible.
  if (plain.length <= MAX_ALIAS && !plain.includes("__") && !plain.endsWith("_")) return alias;
  return hashedPart(alias, MAX_ALIAS);
}

export function envNamespacePart(name: string, taken: ReadonlySet<string>): string {
  let alias = namespacePart(name);
  for (let i = 0; taken.has(mcpNamespace(alias)); i++) {
    alias = hashedPart(`${name}:env:${i}`, MAX_ALIAS);
  }
  return alias;
}

export function buildProjectMcpAlias(
  serverName: string,
  userSlug: string,
  existingAliases: readonly string[],
): string {
  const taken = new Set(
    existingAliases.flatMap((alias) => [mcpNamespace(alias), mcpNamespace(namespacePart(alias))]),
  );
  const base = `${serverName}_${userSlug}`;
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? base : `${base}_${i}`;
    // For new grants shorten the server, not the identity of the authorizing user.
    const alias =
      namespacePart(candidate) === candidate
        ? candidate
        : `${hashedPart(candidate, MAX_ALIAS - userSlug.length - 1)}_${userSlug}`;
    if (!taken.has(mcpNamespace(alias))) return alias;
  }
}

function truncateSummary(summary: string): string {
  const chars = [...summary];
  if (chars.length <= MAX_SUMMARY_CHARS) return summary;
  return `${chars
    .slice(0, MAX_SUMMARY_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

export function createMcpNamespace(
  alias: string,
  description: string | undefined,
  instructions: string | undefined,
  hint: string,
  pending: boolean,
): ToolNamespace {
  const summary = truncateSummary(mcpServerSummary(description, instructions));
  return {
    name: mcpNamespace(alias),
    description: summary ? `${summary}\n${hint}` : hint,
    instructions,
    pending,
  };
}

export interface McpToolSource {
  readonly alias: string;
  readonly namespace: ToolNamespace;
  readonly catalog: McpCatalog;
  call(
    tool: McpTool,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    api: ToolExecutionApi,
  ): Promise<CallToolResult>;
}

// The namespace part is unique. Hash both members of a collision within it, regardless of listing order.
export function createMcpTools(source: McpToolSource) {
  const { alias, namespace, catalog } = source;
  const counts = new Map<string, number>();
  for (const tool of catalog.tools) {
    const plain = createMcpToolName(alias, tool.name);
    counts.set(plain, (counts.get(plain) ?? 0) + 1);
  }
  return catalog.tools.map((tool) => {
    const name = createMcpToolName(alias, tool.name, (plain) => (counts.get(plain) ?? 0) > 1);
    return defineTool({
      name,
      namespace,
      description:
        tool.description?.trim() ||
        tool.title ||
        tool.annotations?.title ||
        `MCP tool ${tool.name} from server ${alias}`,
      parameters: normalizeMcpInputSchema(tool.inputSchema),
      structuredOutputSchema: createMcpResultSchema(tool.outputSchema),
      deferred: true,
      callers: ["tools"],
      execute: async (args, api, context): Promise<ToolExecutionResult> => {
        // Cancelling this waiter must not cancel discovery shared with another call.
        const callArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
        const result = await awaitWithContext(
          source.call(tool, callArgs as Record<string, unknown>, context.abortSignal, api),
          context,
        );
        const content = await toMcpModelContent(alias, result);
        if (
          result.isError &&
          !content.some((block) => block.type === "text" && block.text.trim() !== "")
        ) {
          content.push({
            type: "text",
            text: `MCP tool ${alias}/${tool.name} returned an error`,
          });
        }
        const limited = await limitMcpContent(content);
        const { _meta: _dropped, ...whole } = result;
        return {
          output: limited.content as ToolResultMessage["content"],
          isError: result.isError === true,
          details: { server: alias, tool: tool.name },
          structuredOutput: whole as unknown as JsonValue,
        };
      },
    });
  });
}
