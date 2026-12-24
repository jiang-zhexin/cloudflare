import { formatBytes } from "@/client/format-bytes.ts";
import type { ToolCallView } from "@/client/session-state.ts";

type Args = Record<string, unknown>;
export interface Section {
  label: string;
  content: string;
  language?: string;
}

interface Presentation {
  summary?: string;
  collapsedSummaryOnly?: boolean;
  meta?: string;
  extra?: Args;
  inputs: () => Section[];
  output?: (text: string) => Section[];
}

type Renderer = (args: Args, call: ToolCallView) => Presentation | undefined;

function isObject(value: unknown): value is Args {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function json(label: string, value: unknown): Section {
  return { label, content: JSON.stringify(value, null, 2), language: "json" };
}

function textOrJson(label: string, content: string): Section {
  if (content.length <= 100_000 && /^\s*[[{]/.test(content)) {
    try {
      return json(label, JSON.parse(content));
    } catch {
      // Partial results and ordinary text can start with a JSON delimiter.
    }
  }
  return { label, content };
}

function fileLanguage(path: string): string {
  return path.split(/[./\\]/).pop() ?? "";
}

const read: Renderer = ({ path, offset, limit, ...extra }) => {
  if (
    typeof path !== "string" ||
    (offset !== undefined && typeof offset !== "number") ||
    (limit !== undefined && typeof limit !== "number")
  )
    return;
  const start = offset ?? 1;
  const range =
    limit !== undefined
      ? `:${start}-${start + limit - 1}`
      : offset !== undefined
        ? `:${start}-`
        : "";
  return {
    summary: path + range,
    extra,
    inputs: () => [],
    output: (content) => [{ label: "内容", content, language: fileLanguage(path) }],
  };
};

function lineCount(text: string): number {
  if (!text) return 0;
  let count = text.endsWith("\n") ? 0 : 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) count++;
  return count;
}

const write: Renderer = ({ path, content, ...extra }) => {
  if (typeof path !== "string" || typeof content !== "string") return;
  return {
    summary: path,
    meta: `${lineCount(content)} 行`,
    extra,
    inputs: () => [{ label: "内容", content, language: fileLanguage(path) }],
  };
};

function diffLines(text: string, prefix: string): string {
  return text ? text.replace(/\r?\n$/, "").replace(/^/gm, prefix) : "";
}

const edit: Renderer = ({ path, edits, ...extra }) => {
  if (typeof path !== "string" || !Array.isArray(edits) || !edits.length) return;
  const changes: { oldText: string; newText: string }[] = [];
  let added = 0;
  let removed = 0;
  for (const change of edits) {
    if (!isObject(change)) return;
    const { oldText, newText } = change;
    if (typeof oldText !== "string" || typeof newText !== "string") return;
    changes.push({ oldText, newText });
    added += lineCount(newText);
    removed += lineCount(oldText);
  }
  return {
    summary: path,
    meta: `+${added} −${removed}`,
    extra,
    inputs: () =>
      changes.map(({ oldText, newText }, i) => ({
        label: changes.length === 1 ? "修改" : `修改 ${i + 1}`,
        content: [diffLines(oldText, "- "), diffLines(newText, "+ ")].filter(Boolean).join("\n"),
        language: "diff",
      })),
  };
};

function script(key: string, language: string): Renderer {
  return ({ [key]: content, ...extra }) => {
    if (typeof content !== "string") return;
    const command = key === "command";
    return {
      collapsedSummaryOnly: command,
      summary: command ? (content.split(/\r?\n/, 1)[0] ?? "") : "",
      extra,
      inputs: () => [{ label: command ? "命令" : "脚本", content, language }],
      output: (content) => [{ label: "输出", content }],
    };
  };
}

function fetchResponseBody(content: string, bodyType: unknown, mimeType?: string): Section {
  if (bodyType === "base64") return { label: "base64", content };
  const label = "response body";
  if (bodyType === "markdown") return { label, content, language: "markdown" };
  if (bodyType !== "text" || !mimeType) return { label, content };
  if (mimeType === "application/json" || mimeType.endsWith("+json")) {
    return textOrJson(label, content);
  }
  if (mimeType === "text/markdown") return { label, content, language: "markdown" };
  if (mimeType === "text/html") return { label, content, language: "html" };
  if (mimeType === "text/xml" || mimeType === "application/xml" || mimeType.endsWith("+xml")) {
    return { label, content, language: "xml" };
  }
  return { label, content };
}

const fetchRequest: Renderer = ({ url, method = "GET", headers, body, ...extra }, { details }) => {
  if (typeof method !== "string" || (url !== undefined && typeof url !== "string")) return;
  const { status, contentType, bodyType, byteLength } = isObject(details) ? details : {};
  const mimeType = typeof contentType === "string" ? contentType : undefined;
  const meta: string[] = [];
  if (typeof status === "number") meta.push(String(status));
  if (mimeType) meta.push(mimeType);
  if ((bodyType === "base64" || bodyType === "image") && typeof byteLength === "number") {
    meta.push(formatBytes(byteLength));
  }
  return {
    summary: url === undefined ? undefined : `${method} ${url}`,
    meta: meta.join(" · "),
    extra,
    inputs: () => {
      const sections: Section[] = [];
      const lines: string[] = [];
      const fields = isObject(headers) ? Object.entries(headers) : [];
      if (url !== undefined) {
        let target: URL | undefined;
        try {
          target = new URL(url);
        } catch {
          // A partial or invalid URL is still visible in the summary.
        }
        if (target && (target.protocol === "http:" || target.protocol === "https:")) {
          // RFC 9112 §3.2.1: HTTP/1.1 origin-form for display, not the negotiated wire protocol.
          lines.push(`${method} ${target.pathname}${target.search} HTTP/1.1`);
          if (!fields.some(([key]) => key.toLowerCase() === "host")) {
            lines.push(`Host: ${target.host}`);
          }
        }
      }
      for (const [key, value] of fields) lines.push(`${key}: ${value}`);
      if (lines.length) {
        sections.push({ label: "request", content: lines.join("\n"), language: "http" });
      }
      if (body !== undefined)
        sections.push(
          typeof body === "string" ? textOrJson("request body", body) : json("request body", body),
        );
      return sections;
    },
    output: (text) => {
      const boundary = text.indexOf("\n\n");
      if (!text.startsWith("HTTP ")) return [{ label: "response", content: text }];
      if (boundary < 0) return [{ label: "response", content: text, language: "http" }];
      return [
        { label: "response", content: text.slice(0, boundary), language: "http" },
        fetchResponseBody(text.slice(boundary + 2), bodyType, mimeType),
      ];
    },
  };
};

const readConversation: Renderer = (args) => {
  const parts: string[] = [];
  if (typeof args.entryId === "number") parts.push(`#${args.entryId}`);
  if (typeof args.role === "string" && args.role !== "all") parts.push(args.role);
  if (args.hasMedia === true) parts.push("media");
  if (typeof args.mediaFormat === "string" && args.mediaFormat !== "url") {
    parts.push(args.mediaFormat);
  }
  return {
    summary: parts.join(" · ") || "读取对话历史",
    inputs: () => [json("参数", args)],
  };
};

const shareFile: Renderer = ({ path, filename, ...extra }) => {
  if (typeof path !== "string") return;
  const label = typeof filename === "string" && filename.length > 0 ? filename : undefined;
  return {
    summary: path,
    meta: label,
    extra,
    inputs: () => [],
  };
};

const scheduleTool: Renderer = ({ action, name, id, script: code, ...extra }) => {
  if (typeof action !== "string") return;
  const target =
    typeof name === "string" && name.length > 0
      ? name
      : typeof id === "string" && id.length > 0
        ? id
        : undefined;
  return {
    summary: target ? `${action} · ${target}` : action,
    extra,
    inputs: () => {
      const sections: Section[] = [];
      if (typeof code === "string" && code.length > 0) {
        sections.push({ label: "脚本", content: code, language: "javascript" });
      }
      return sections;
    },
  };
};

const powershell = script("command", "powershell");
const renderers = new Map<string, Renderer>([
  ["read", read],
  ["write", write],
  ["edit", edit],
  ["bash", script("command", "bash")],
  ["powershell", powershell],
  ["pwsh", powershell],
  ["fetch", fetchRequest],
  ["schedule", scheduleTool],
  ["codemode", script("code", "javascript")],
  ["read_conversation", readConversation],
  ["share_file", shareFile],
]);

export function presentTool(call: ToolCallView): Presentation {
  const { name, args, subject } = call;
  // A fetch result may be loaded without the assistant entry that supplied its arguments.
  const input = name === "fetch" && args === undefined ? {} : args;
  const view = (isObject(input) ? renderers.get(name)?.(input, call) : undefined) ?? {
    inputs: () => {
      if (args === undefined) return [];
      if (typeof args === "string") return [{ label: "参数预览", content: args, language: "json" }];
      return [json("参数", args)];
    },
  };
  // Codemode keeps the target path intact even when the argument preview is truncated.
  const path = subject?.path;
  if ((name === "write" || name === "edit") && typeof path === "string" && path.length > 0) {
    return { ...view, summary: path };
  }
  return view;
}

export function outputSections(call: ToolCallView, view: Presentation): Section[] {
  const sections: Section[] = [];
  if (call.output) {
    if (call.isError || call.status === "error")
      sections.push({ label: "错误", content: call.output });
    else if (view.output) sections.push(...view.output(call.output));
    else sections.push(textOrJson("输出", call.output));
  }
  if (call.error && call.error !== call.output)
    sections.push({ label: "错误", content: call.error });
  return sections;
}
