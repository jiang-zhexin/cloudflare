import type { ConversationId, ToolRegistration } from "@earendil-works/pi-durable";

import type { LockedEnvPromptContext, RemoteContextFile, RemoteSkill } from "./remote-context.ts";

export interface ConversationEnvContextStore {
  get(conversationId: ConversationId): Promise<LockedEnvPromptContext | undefined>;
  set(conversationId: ConversationId, snapshot: LockedEnvPromptContext): Promise<void>;
}

export interface ToolPromptGuidelineContext {
  readonly exposure: "direct" | "codemode";
  readonly declaredNames: ReadonlySet<string>;
  readonly callableNames: ReadonlySet<string>;
}

export type ToolPromptGuidelines =
  | readonly string[]
  | ((context: ToolPromptGuidelineContext) => readonly string[]);

export interface ToolPromptContribution {
  readonly snippet?: string;
  readonly guidelines?: ToolPromptGuidelines;
}

export type PromptAnnotatedTool<T extends ToolRegistration = ToolRegistration> = T & {
  readonly promptSnippet?: string;
  readonly promptGuidelines?: ToolPromptGuidelines;
};

/** Attach system-prompt metadata (`<tools>` snippet and `<rules>` guidelines) to a custom tool. */
export function withToolPrompt<T extends ToolRegistration>(
  tool: T,
  contribution: ToolPromptContribution,
): PromptAnnotatedTool<T> {
  return {
    ...tool,
    ...(contribution.snippet === undefined ? {} : { promptSnippet: contribution.snippet }),
    ...(contribution.guidelines === undefined ? {} : { promptGuidelines: contribution.guidelines }),
  };
}

/**
 * Fallback prompt contributions for tools created by upstream packages (`@earendil-works/pi-durable`)
 * whose `ToolRegistration` objects do not carry `promptSnippet` / `promptGuidelines`.
 */
const EXTERNAL_TOOL_PROMPT_CONTRIBUTIONS: Readonly<Record<string, ToolPromptContribution>> = {
  read: {
    snippet: "Read file contents",
    guidelines: ["Use read to examine files instead of cat or sed."],
  },
  edit: {
    snippet:
      "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
    guidelines: [
      "Use edit for targeted changes. Batch changes to one file in a single call.",
      "Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
    ],
  },
  write: {
    snippet: "Create or overwrite files",
    guidelines: ["Use write only for new files or complete rewrites."],
  },
  bash: {
    snippet: "Execute bash commands (ls, grep, find, etc.)",
  },
  powershell: {
    snippet: "Execute PowerShell commands",
  },
  grep: {
    snippet: "Search file contents for patterns (respects .gitignore)",
  },
  find: {
    snippet: "Find files by glob pattern (respects .gitignore)",
  },
  ls: {
    snippet: "List directory contents",
  },
  codemode: {
    snippet: "Run JavaScript that calls other tools",
    guidelines: [
      "Use codemode to chain dependent calls, filter large outputs, or access tools only available through codemode. Use Promise.allSettled for independent calls within scripts.",
    ],
  },
};

function getToolPromptSnippet(tool: ToolRegistration): string | undefined {
  const annotated = tool as PromptAnnotatedTool;
  if (typeof annotated.promptSnippet === "string" && annotated.promptSnippet.trim().length > 0) {
    return annotated.promptSnippet.trim();
  }
  return (
    EXTERNAL_TOOL_PROMPT_CONTRIBUTIONS[tool.name]?.snippet ?? firstLineSnippet(tool.description)
  );
}

function getToolPromptGuidelines(
  tool: ToolRegistration,
  context: ToolPromptGuidelineContext,
): readonly string[] {
  const annotated = tool as PromptAnnotatedTool;
  const source =
    annotated.promptGuidelines ?? EXTERNAL_TOOL_PROMPT_CONTRIBUTIONS[tool.name]?.guidelines;
  if (source === undefined) return [];
  return typeof source === "function" ? source(context) : source;
}

function firstLineSnippet(description: string | undefined): string | undefined {
  if (!description) return undefined;
  const firstLine = description.split(/\r?\n/, 1)[0]?.trim();
  if (!firstLine) return undefined;
  const sentenceEnd = firstLine.indexOf(". ");
  const candidate =
    sentenceEnd > 0 ? firstLine.slice(0, sentenceEnd) : firstLine.replace(/\.$/, "");
  return candidate.trim() || undefined;
}

export type PromptEnvKind = "sandbox" | "remote";

export function buildPreamble(envKind: PromptEnvKind): string {
  return envKind === "remote"
    ? "You are a coding assistant. Help users inspect files, run commands, and modify code."
    : "You are a concise, helpful assistant.";
}

export function buildToolsSection(declaredTools: readonly ToolRegistration[]): string {
  const lines: string[] = [];
  for (const tool of declaredTools) {
    const snippet = getToolPromptSnippet(tool);
    if (!snippet) continue;
    lines.push(`- ${tool.name}: ${snippet}`);
  }
  const toolsList = lines.length > 0 ? lines.join("\n") : "(none)";
  return `${toolsList}\n\nAdditional tools may be available.`;
}

export function buildRulesSection(options: {
  readonly declaredTools: readonly ToolRegistration[];
  readonly callableTools: readonly ToolRegistration[];
  readonly envKind: PromptEnvKind;
  readonly hasMcp: boolean;
}): string {
  const rules: string[] = [];
  const seen = new Set<string>();
  const addRule = (rule: string): void => {
    const normalized = rule.trim();
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    rules.push(normalized);
  };

  const declaredNames = new Set(options.declaredTools.map((tool) => tool.name));
  const callableNames = new Set(options.callableTools.map((tool) => tool.name));
  const hasBash = declaredNames.has("bash");
  const hasPowerShell = declaredNames.has("powershell");
  const hasGrep = declaredNames.has("grep");
  const hasFind = declaredNames.has("find");
  const hasLs = declaredNames.has("ls");

  if ((hasBash || hasPowerShell) && !hasGrep && !hasFind && !hasLs) {
    if (hasBash && hasPowerShell) {
      addRule(
        "Use bash or PowerShell for file operations like listing, searching, and finding files",
      );
    } else if (hasPowerShell) {
      addRule("Use PowerShell for file operations like listing, searching, and finding files");
    } else {
      addRule("Use bash for file operations like ls, rg, find");
    }
  }

  addRule("Call independent tools directly in parallel in a single response.");

  const directContext: ToolPromptGuidelineContext = {
    exposure: "direct",
    declaredNames,
    callableNames,
  };
  for (const tool of options.declaredTools) {
    for (const rule of getToolPromptGuidelines(tool, directContext)) {
      addRule(rule);
    }
  }

  if (declaredNames.has("codemode")) {
    const codemodeContext: ToolPromptGuidelineContext = {
      exposure: "codemode",
      declaredNames,
      callableNames,
    };
    for (const tool of options.callableTools) {
      if (declaredNames.has(tool.name)) continue;
      for (const rule of getToolPromptGuidelines(tool, codemodeContext)) {
        addRule(rule);
      }
    }
  }

  addRule(
    "User messages may begin with a display name in brackets (e.g. [Alice]); treat it as speaker attribution.",
  );
  if (options.hasMcp) {
    addRule(
      "Authorized MCP servers are exposed to codemode under mcp__<server>_<user> namespaces; prefer the current speaker's namespace unless asked to use another member's server.",
    );
  }
  addRule(
    "For interactive previews, use a top-level `artifact` fenced code block containing one HTML page. Use `html` for source-only examples. The iframe is full-width and min(32rem, 65dvh) tall in the chat. Fit the iframe viewport responsively, including on mobile and in fullscreen; avoid unnecessary scrollbars without clipping content.",
  );
  addRule(
    "Prefer inline CSS and JavaScript in artifacts. If needed, pin trusted libraries to exact versions: https://esm.sh (JS) or https://cdn.jsdelivr.net (JS, CSS, fonts). Use data URLs for images and media. Fetch, WebSockets, workers and persistent storage are unavailable. Never include sensitive data.",
  );
  addRule(
    "Unless another style is requested, match the chat's warm paper/charcoal palette in artifacts. Use `:root { color-scheme: light dark }` and `@media (prefers-color-scheme: dark)`. Light/dark colors: background #faf8f4/#1b1916, surface #fffdf9/#23201c, text #2a2621/#f0e9de, muted #665d53/#c4b5a2, accent text #9f4026/#e99c73, terracotta buttons #ad4b2e/#b55234 with #fffdf9 text. Redraw canvas charts on theme changes.",
  );
  addRule("Be concise in your responses");
  if (options.envKind === "sandbox") {
    addRule(
      "The workspace is a minimal 64 MiB sandbox intended for file management and simple shell commands; avoid installing software or running heavy runtimes/builds. Only use file or shell tools when the task actually needs workspace files or command execution; answer plain questions directly.",
    );
  }
  addRule("Show file paths clearly when working with files");

  return rules.map((rule) => `- ${rule}`).join("\n");
}

export function renderProjectContextSection(
  contextFiles: readonly RemoteContextFile[],
): string | undefined {
  if (contextFiles.length === 0) return undefined;
  return [
    "Project-specific instructions and guidelines:",
    ...contextFiles.map(
      ({ path, content }) =>
        `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
    ),
  ].join("\n\n");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function renderSkillsSection(
  skills: readonly RemoteSkill[],
  options: {
    readonly declaredTools: readonly ToolRegistration[];
    readonly callableTools: readonly ToolRegistration[];
  },
): string | undefined {
  if (skills.length === 0) return undefined;

  const declaredNames = new Set(options.declaredTools.map((tool) => tool.name));
  const callableNames = new Set(options.callableTools.map((tool) => tool.name));
  const readers = ["read", "bash"] as const;

  const fileReadTool: "read" | "bash" | "indirect" | undefined =
    readers.find((tool) => declaredNames.has(tool)) ??
    (readers.some((tool) => callableNames.has(tool)) ? "indirect" : undefined);

  if (fileReadTool === undefined) return undefined;

  const readHint =
    fileReadTool === "read"
      ? "Use the read tool to load a skill's file when the task matches its description."
      : fileReadTool === "bash"
        ? "Use bash to load a skill's file when the task matches its description."
        : "Load a skill's file when the task matches its description.";

  const lines = [
    "The following skills provide specialized instructions for specific tasks.",
    readHint,
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
    "",
    "<available_skills>",
  ];

  for (const skill of skills) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
    lines.push("  </skill>");
  }

  lines.push("</available_skills>");
  return lines.join("\n");
}

export function formatCwdSection(cwd: string): string {
  return cwd.replace(/\\/g, "/");
}
