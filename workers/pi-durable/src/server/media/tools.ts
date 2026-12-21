import { posix, win32 } from "node:path";

import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineExtension,
  defineTool,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Extension,
  type JsonObject,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type { BinaryReader, ExecutionEnv } from "@earendil-works/pi-durable/env";
import { arr, bool, int, lit, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

import { withToolPrompt } from "@/server/agent/system-prompt.ts";
import type { ResolvedConversationEnv } from "@/server/env/client.ts";

import {
  buildEntryMediaUrl,
  buildSharedFileStoredName,
  buildSharedFileUrl,
  bytesToHex,
  listEntryMediaBlocks,
  mimeTypeForFilename,
  sanitizeShareFilename,
  SHARE_DIR_SEGMENTS,
  SHARE_HASH_HEX_LENGTH,
} from "./core.ts";

export interface ConversationMediaContext {
  readonly projectId: string | undefined;
  readonly mediaKey: CryptoKey;
  readonly getEnvMeta: (env: ExecutionEnv) => ResolvedConversationEnv | undefined;
}

const MAX_LIST_LIMIT = 50;
const DEFAULT_LIST_LIMIT = 20;
const MAX_BASE64_LIMIT = 4;
const SCAN_PAGE_SIZE = 100;
const MAX_SCANNED_ENTRIES = 1_000;
const DEFAULT_LIST_TEXT_CHARS = 4_000;
const DEFAULT_SINGLE_TEXT_CHARS = 50_000;
const MAX_TEXT_CHARS_CAP = 100_000;

const SHARE_CHUNK_BYTES = 512 * 1024;
const SHA256_OUTPUT_RE = /^([0-9a-f]{64})(?:\s|$)/i;
const POWERSHELL_PROGRAMS = ["pwsh", "powershell"] as const;
const POWERSHELL_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
] as const;

type ReadEntryRole = "user" | "assistant" | "tool" | "system";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classifyEntryRole(entry: EntryRecord): ReadEntryRole | null {
  const first = entry.model?.[0];
  if (first !== undefined) {
    if (first.role === "user") {
      return entry.kind === "pi.compaction" ? "system" : "user";
    }
    if (first.role === "assistant") return "assistant";
    if (first.role === "toolResult") return "tool";
    if (first.role === "system") return "system";
  }
  if (entry.kind === "pi.compaction") return "system";
  return null;
}

function extractEntryText(entry: EntryRecord): {
  readonly text: string;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly isError?: boolean;
  readonly timestamp?: number;
} {
  const model = entry.model;
  if (!Array.isArray(model) || model.length === 0) {
    return { text: "" };
  }

  const parts: string[] = [];
  let toolName: string | undefined;
  let toolCallId: string | undefined;
  let isError: boolean | undefined;
  let timestamp: number | undefined;

  for (const message of model) {
    if (!isRecord(message)) continue;
    if (timestamp === undefined && typeof message.timestamp === "number") {
      timestamp = message.timestamp;
    }
    if (message.role === "toolResult") {
      if (typeof message.toolName === "string") toolName = message.toolName;
      if (typeof message.toolCallId === "string") toolCallId = message.toolCallId;
      if (message.isError === true) isError = true;
    }

    const content = message.content;
    if (typeof content === "string") {
      if (content.length > 0) parts.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        parts.push(block.text);
      } else if (block.type === "toolCall" && typeof block.name === "string") {
        parts.push(`[toolCall: ${block.name}]`);
      }
    }
  }

  return {
    text: parts.join("\n"),
    ...(toolName === undefined ? {} : { toolName }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(isError === undefined ? {} : { isError }),
    ...(timestamp === undefined ? {} : { timestamp }),
  };
}

// --- read_conversation tool ---

const readConversationParameters = obj(
  {
    entryId: opt(int({ description: "Read a single specific entry by ID with full text." })),
    beforeEntryId: opt(
      int({ description: "Only return entries with entryId < beforeEntryId (paginate older)." }),
    ),
    afterEntryId: opt(
      int({ description: "Only return entries with entryId > afterEntryId (paginate newer)." }),
    ),
    order: opt(
      oneOf(["ascending", "descending"], {
        description: "Order of returned entries (default: descending, newest first).",
      }),
    ),
    limit: opt(
      int({
        description:
          "Maximum number of matching entries to return (1-50, default: 20 for mediaFormat='url', 1 and max 4 for mediaFormat='base64').",
      }),
    ),
    role: opt(
      oneOf(["all", "user", "assistant", "tool"], {
        description: "Filter by entry role (default: all).",
      }),
    ),
    hasMedia: opt(bool({ description: "When true, only return entries that contain images." })),
    mimeTypePrefix: opt(
      str({
        description:
          "Filter media items by MIME type prefix (e.g. 'image/'). Implies matching entries with such media when hasMedia is not false.",
      }),
    ),
    mediaFormat: opt(
      oneOf(["url", "base64"], {
        description:
          "Media representation: 'url' (default, metadata + URL) or 'base64' (includes base64 data, plus type:'image' for image MIME types so it can be passed directly to models.generateImages/classify).",
      }),
    ),
    mediaIndex: opt(
      int({ description: "Optional 0-based media index within an entry to select one item." }),
    ),
    maxTextChars: opt(
      int({
        description:
          "Max characters per entry text (default: 4000 for lists, 50000 when entryId is set).",
      }),
    ),
  },
  { open: true },
);

const readMediaItemSchema = obj({
  index: int(),
  mimeType: str(),
  url: str(),
  bytes: opt(int()),
  filename: opt(str()),
  type: opt(lit("image")),
  data: opt(str()),
});

const readEntrySchema = obj({
  entryId: int(),
  kind: str(),
  role: oneOf(["user", "assistant", "tool", "system"]),
  text: opt(str()),
  textTruncated: opt(bool()),
  toolName: opt(str()),
  toolCallId: opt(str()),
  isError: opt(bool()),
  timestamp: opt(int()),
  media: arr(readMediaItemSchema),
});

const readConversationOutputSchema = obj({
  entries: arr(readEntrySchema),
  hasMore: bool(),
});

function createReadConversationTool(getMediaContext: () => ConversationMediaContext) {
  return defineTool({
    name: "read_conversation",
    description:
      "Read committed entries and inline images from the current conversation's visible history, including verbatim entries before compaction. Returns images as URLs by default, or as base64 image objects (mediaFormat: 'base64') ready to pass into models.generateImages(), models.classify(), or MCP tools.",
    parameters: readConversationParameters,
    structuredOutputSchema: readConversationOutputSchema,
    callers: ["tools"],
    execute: async (args, api, context): Promise<ToolExecutionResult> => {
      const mediaCtx = getMediaContext();
      if (!mediaCtx.projectId) {
        return {
          output: [{ type: "text", text: "Project is not initialized." }],
          isError: true,
        };
      }

      const mediaFormat = args.mediaFormat ?? "url";
      const roleFilter = args.role ?? "all";
      const order = args.order ?? "descending";
      const mimePrefix = args.mimeTypePrefix?.trim().toLowerCase();
      const requireMedia =
        args.hasMedia === true ||
        (args.hasMedia !== false && mimePrefix !== undefined && mimePrefix.length > 0);

      if (
        args.entryId !== undefined &&
        (!Number.isSafeInteger(args.entryId) || args.entryId <= 0)
      ) {
        return {
          output: [{ type: "text", text: "entryId must be a positive integer." }],
          isError: true,
        };
      }
      if (
        args.mediaIndex !== undefined &&
        (!Number.isSafeInteger(args.mediaIndex) || args.mediaIndex < 0)
      ) {
        return {
          output: [{ type: "text", text: "mediaIndex must be a non-negative integer." }],
          isError: true,
        };
      }

      const defaultLimit = mediaFormat === "base64" ? 1 : DEFAULT_LIST_LIMIT;
      const maxLimit = mediaFormat === "base64" ? MAX_BASE64_LIMIT : MAX_LIST_LIMIT;
      const requestedLimit = args.limit ?? defaultLimit;
      if (
        !Number.isSafeInteger(requestedLimit) ||
        requestedLimit < 1 ||
        requestedLimit > maxLimit
      ) {
        return {
          output: [
            {
              type: "text",
              text:
                mediaFormat === "base64"
                  ? `limit must be between 1 and ${MAX_BASE64_LIMIT} when mediaFormat is 'base64'.`
                  : `limit must be between 1 and ${MAX_LIST_LIMIT}.`,
            },
          ],
          isError: true,
        };
      }

      const defaultTextChars =
        args.entryId !== undefined ? DEFAULT_SINGLE_TEXT_CHARS : DEFAULT_LIST_TEXT_CHARS;
      const maxTextChars = Math.min(
        MAX_TEXT_CHARS_CAP,
        Math.max(0, args.maxTextChars ?? defaultTextChars),
      );

      const matched: { readonly entry: EntryRecord; readonly role: ReadEntryRole }[] = [];
      let hasMore = false;

      await api.commit(async (tx) => {
        if (args.entryId !== undefined) {
          const id = args.entryId as EntryId;
          const page = await tx.scanEntries(
            { conversationId: api.conversationId, minEntryId: id, maxEntryId: id },
            1,
          );
          const found = page.items[0];
          if (found !== undefined) {
            const role = classifyEntryRole(found);
            if (role !== null) {
              matched.push({ entry: found, role });
            }
          }
          return;
        }

        const minEntryId =
          args.afterEntryId !== undefined && Number.isSafeInteger(args.afterEntryId)
            ? ((args.afterEntryId + 1) as EntryId)
            : undefined;
        const maxEntryId =
          args.beforeEntryId !== undefined && Number.isSafeInteger(args.beforeEntryId)
            ? ((args.beforeEntryId - 1) as EntryId)
            : undefined;
        if (minEntryId !== undefined && maxEntryId !== undefined && minEntryId > maxEntryId) {
          return;
        }

        let cursor: Cursor | undefined;
        let scanned = 0;

        while (matched.length <= requestedLimit && scanned < MAX_SCANNED_ENTRIES) {
          const page = await tx.scanEntries(
            {
              conversationId: api.conversationId,
              order,
              ...(minEntryId === undefined ? {} : { minEntryId }),
              ...(maxEntryId === undefined ? {} : { maxEntryId }),
            },
            SCAN_PAGE_SIZE,
            cursor,
          );
          for (const entry of page.items) {
            scanned++;
            const role = classifyEntryRole(entry);
            if (role === null) continue;
            if (roleFilter !== "all" && role !== roleFilter) continue;

            const mediaBlocks = listEntryMediaBlocks(entry).filter((block) => {
              if (args.mediaIndex !== undefined && block.index !== args.mediaIndex) return false;
              if (mimePrefix && !block.mimeType.toLowerCase().startsWith(mimePrefix)) return false;
              return true;
            });
            if (requireMedia && mediaBlocks.length === 0) continue;

            if (matched.length === requestedLimit) {
              hasMore = true;
              return;
            }
            matched.push({ entry, role });
          }
          cursor = page.next;
          if (cursor === undefined) break;
        }
        if (cursor !== undefined) {
          hasMore = true;
        }
      }, context);

      const projectId = mediaCtx.projectId;
      const resultEntries: JsonObject[] = [];

      for (const { entry, role } of matched) {
        const extracted = extractEntryText(entry);
        const rawMedia = listEntryMediaBlocks(entry).filter((block) => {
          if (args.mediaIndex !== undefined && block.index !== args.mediaIndex) return false;
          if (mimePrefix && !block.mimeType.toLowerCase().startsWith(mimePrefix)) return false;
          return true;
        });

        const mediaItems: JsonObject[] = await Promise.all(
          rawMedia.map(async (block) => {
            const url = await buildEntryMediaUrl({
              projectId,
              entryId: entry.id,
              index: block.index,
              mimeType: block.mimeType,
              ...(block.filename === undefined ? {} : { filename: block.filename }),
              mediaKey: mediaCtx.mediaKey,
            });
            const isImage = block.mimeType.toLowerCase().startsWith("image/");
            const item: JsonObject = {
              index: block.index,
              mimeType: block.mimeType,
              url,
              ...(block.bytes === undefined ? {} : { bytes: block.bytes }),
              ...(block.filename === undefined ? {} : { filename: block.filename }),
              ...(mediaFormat === "base64"
                ? {
                    ...(isImage ? { type: "image" } : {}),
                    data: block.data,
                  }
                : {}),
            };
            return item;
          }),
        );

        let text: string | undefined;
        let textTruncated: boolean | undefined;
        if (extracted.text.length > 0 && maxTextChars > 0) {
          if (extracted.text.length > maxTextChars) {
            text = extracted.text.slice(0, maxTextChars);
            textTruncated = true;
          } else {
            text = extracted.text;
          }
        }

        resultEntries.push({
          entryId: entry.id,
          kind: entry.kind,
          role,
          ...(text === undefined ? {} : { text }),
          ...(textTruncated === undefined ? {} : { textTruncated }),
          ...(extracted.toolName === undefined ? {} : { toolName: extracted.toolName }),
          ...(extracted.toolCallId === undefined ? {} : { toolCallId: extracted.toolCallId }),
          ...(extracted.isError === undefined ? {} : { isError: extracted.isError }),
          ...(extracted.timestamp === undefined ? {} : { timestamp: extracted.timestamp }),
          media: mediaItems,
        });
      }

      const structured: JsonObject = {
        entries: resultEntries,
        hasMore,
      };
      return {
        output: [
          {
            type: "text",
            text: `Read ${resultEntries.length} conversation ${resultEntries.length === 1 ? "entry" : "entries"}${hasMore ? " (more available)" : ""}.`,
          },
        ],
        structuredOutput: structured,
        details: {
          count: resultEntries.length,
          hasMore,
          mediaFormat,
        },
      };
    },
  });
}

// --- share_file tool ---

async function runArgvCommand(
  env: ExecutionEnv,
  argv: readonly string[],
  extraEnv: Record<string, string> | undefined,
  context: Context,
): Promise<{ readonly ok: boolean; readonly stdout: string }> {
  let stdout = "";
  const result = await env.exec(
    argv,
    {
      inheritEnv: true,
      ...(extraEnv === undefined ? {} : { env: extraEnv }),
      onOutput: (chunk, _ctx, info) => {
        if (info.stream === "stdout" && stdout.length < 4096) {
          stdout += chunk;
        }
      },
    },
    context,
  );
  return { ok: result.ok && result.value.exitCode === 0, stdout };
}

async function computeLocalSha256Prefix(
  env: ExecutionEnv,
  srcPath: string,
  os: string,
  context: Context,
): Promise<string | null> {
  const candidates: readonly {
    readonly argv: readonly string[];
    readonly extraEnv?: Record<string, string>;
  }[] =
    os === "windows"
      ? POWERSHELL_PROGRAMS.map((program) => ({
          argv: [
            program,
            ...POWERSHELL_ARGS,
            "(Get-FileHash -Algorithm SHA256 -LiteralPath $env:PI_SHARE_SRC).Hash.ToLowerInvariant()",
          ],
          extraEnv: { PI_SHARE_SRC: srcPath },
        }))
      : os === "darwin"
        ? [{ argv: ["shasum", "-a", "256", "--", srcPath] }, { argv: ["sha256sum", "--", srcPath] }]
        : [
            { argv: ["sha256sum", "--", srcPath] },
            { argv: ["shasum", "-a", "256", "--", srcPath] },
          ];

  for (const candidate of candidates) {
    const res = await runArgvCommand(env, candidate.argv, candidate.extraEnv, context);
    if (!res.ok) continue;
    const match = SHA256_OUTPUT_RE.exec(res.stdout.trim());
    if (match?.[1] !== undefined) {
      return match[1].slice(0, SHARE_HASH_HEX_LENGTH).toLowerCase();
    }
  }
  return null;
}

async function computeStreamingSha256Prefix(
  reader: BinaryReader,
  context: Context,
): Promise<string> {
  const WorkerDigestStream = (crypto as Crypto & { readonly DigestStream: typeof DigestStream })
    .DigestStream;
  const digestStream = new WorkerDigestStream("SHA-256");
  const writer = digestStream.getWriter();
  let offset = 0;
  try {
    while (true) {
      const read = await reader.read(offset, SHARE_CHUNK_BYTES, context);
      if (!read.ok) {
        throw new Error(read.error.message || "Failed to read file while hashing.");
      }
      if (read.value.byteLength === 0) break;
      await writer.write(read.value);
      offset += read.value.byteLength;
    }
    await writer.close();
  } catch (error) {
    await writer.abort(error).catch(() => undefined);
    throw error;
  }
  const digest = new Uint8Array(await digestStream.digest);
  return bytesToHex(digest, SHARE_HASH_HEX_LENGTH / 2);
}

async function copyFileLocally(
  env: ExecutionEnv,
  srcPath: string,
  dstPath: string,
  os: string,
  context: Context,
): Promise<boolean> {
  const candidates: readonly {
    readonly argv: readonly string[];
    readonly extraEnv?: Record<string, string>;
  }[] =
    os === "windows"
      ? POWERSHELL_PROGRAMS.map((program) => ({
          argv: [
            program,
            ...POWERSHELL_ARGS,
            "Copy-Item -LiteralPath $env:PI_SHARE_SRC -Destination $env:PI_SHARE_DST -Force",
          ],
          extraEnv: { PI_SHARE_SRC: srcPath, PI_SHARE_DST: dstPath },
        }))
      : os === "darwin"
        ? [{ argv: ["cp", "-c", "--", srcPath, dstPath] }, { argv: ["cp", "--", srcPath, dstPath] }]
        : [
            { argv: ["cp", "--reflink=auto", "--", srcPath, dstPath] },
            { argv: ["cp", "--", srcPath, dstPath] },
          ];

  for (const candidate of candidates) {
    const res = await runArgvCommand(env, candidate.argv, candidate.extraEnv, context);
    if (res.ok) return true;
  }
  return false;
}

async function copyFileStreaming(
  env: ExecutionEnv,
  reader: BinaryReader,
  dstPath: string,
  context: Context,
): Promise<void> {
  const created = await env.writeFile(dstPath, new Uint8Array(0), context);
  if (!created.ok) {
    throw new Error(created.error.message || "Failed to create shared file.");
  }
  let offset = 0;
  while (true) {
    const read = await reader.read(offset, SHARE_CHUNK_BYTES, context);
    if (!read.ok) {
      throw new Error(read.error.message || "Failed to read source file while copying.");
    }
    if (read.value.byteLength === 0) break;
    const appended = await env.appendFile(dstPath, read.value, context);
    if (!appended.ok) {
      throw new Error(appended.error.message || "Failed to write shared file.");
    }
    offset += read.value.byteLength;
  }
}

function sameEnvPath(a: string, b: string, isWindows: boolean): boolean {
  if (isWindows) {
    return (
      win32.normalize(a).replace(/\//g, "\\").toLowerCase() ===
      win32.normalize(b).replace(/\//g, "\\").toLowerCase()
    );
  }
  return posix.normalize(a) === posix.normalize(b);
}

const shareFileParameters = obj(
  {
    path: str({
      description:
        "Path to a regular file in the execution environment (relative to cwd or absolute). Directories and special files are not allowed.",
    }),
    filename: opt(
      str({
        description:
          "Optional filename for the shared URL and download name (defaults to the source file's basename).",
      }),
    ),
  },
  { open: true },
);

const shareFileOutputSchema = obj({
  url: str(),
  sharePath: str(),
  filename: str(),
  mimeType: str(),
  bytes: int(),
  hash: str(),
});

function createShareFileTool(getMediaContext: () => ConversationMediaContext) {
  return withToolPrompt(
    defineTool({
      name: "share_file",
      description:
        "Copy a regular file from the execution environment into ~/.pi/share/<hash>-<filename> and return a shareable HTTPS URL. Use the returned URL in Markdown (![description](url) for images, [filename](url) for downloads) or pass it to MCP tools.",
      parameters: shareFileParameters,
      structuredOutputSchema: shareFileOutputSchema,
      callers: ["model", "tools"],
      execute: async (args, api, context): Promise<ToolExecutionResult> => {
        const mediaCtx = getMediaContext();
        if (!mediaCtx.projectId) {
          return {
            output: [{ type: "text", text: "Project is not initialized." }],
            isError: true,
          };
        }

        const env = api.env;
        if (env === undefined) {
          return {
            output: [{ type: "text", text: "No execution environment is available." }],
            isError: true,
          };
        }
        const meta = mediaCtx.getEnvMeta(env);
        if (meta === undefined) {
          return {
            output: [{ type: "text", text: "Execution environment metadata is unavailable." }],
            isError: true,
          };
        }

        const opened = await env.openBinaryReader(args.path, undefined, context);
        if (!opened.ok) {
          return {
            output: [
              {
                type: "text",
                text: `Cannot share "${args.path}": ${opened.error.message}`,
              },
            ],
            isError: true,
          };
        }

        const reader = opened.value;
        try {
          const infoRes = await reader.info(context);
          if (!infoRes.ok) {
            return {
              output: [{ type: "text", text: `Failed to stat file: ${infoRes.error.message}` }],
              isError: true,
            };
          }
          const info = infoRes.value;
          if (info.kind !== "file") {
            return {
              output: [{ type: "text", text: `Only regular files can be shared: ${args.path}` }],
              isError: true,
            };
          }

          const filename = sanitizeShareFilename(args.filename ?? info.name);
          if (filename === undefined) {
            return {
              output: [{ type: "text", text: "Invalid filename." }],
              isError: true,
            };
          }
          const mimeType = mimeTypeForFilename(filename);

          const canonicalRes = await env.canonicalPath(args.path, context);
          const absRes = canonicalRes.ok
            ? canonicalRes
            : await env.absolutePath(args.path, context);
          if (!absRes.ok) {
            return {
              output: [
                { type: "text", text: `Failed to resolve file path: ${absRes.error.message}` },
              ],
              isError: true,
            };
          }
          const srcPath = absRes.value;

          const isWindows = meta.remoteInfo.os === "windows" || meta.remoteInfo.separator === "\\";
          const pathApi = isWindows ? win32 : posix;

          const hash =
            (await computeLocalSha256Prefix(env, srcPath, meta.remoteInfo.os, context)) ??
            (await computeStreamingSha256Prefix(reader, context));

          const shareDir = pathApi.join(meta.remoteInfo.home, ...SHARE_DIR_SEGMENTS);
          const storedName = buildSharedFileStoredName(hash, filename);
          const sharePath = pathApi.join(shareDir, storedName);

          const alreadyAtDest = sameEnvPath(srcPath, sharePath, isWindows);
          let needsCopy = !alreadyAtDest;
          if (needsCopy) {
            const existing = await env.fileInfo(sharePath, context);
            if (
              existing.ok &&
              existing.value.kind === "file" &&
              existing.value.size === info.size
            ) {
              needsCopy = false;
            }
          }

          if (needsCopy) {
            const createdDir = await env.createDir(shareDir, { recursive: true }, context);
            if (!createdDir.ok) {
              return {
                output: [
                  {
                    type: "text",
                    text: `Failed to create share directory: ${createdDir.error.message}`,
                  },
                ],
                isError: true,
              };
            }

            const tmpPath = pathApi.join(
              shareDir,
              `.tmp-${hash}-${crypto.randomUUID().slice(0, 8)}`,
            );
            try {
              const copiedLocally = await copyFileLocally(
                env,
                srcPath,
                tmpPath,
                meta.remoteInfo.os,
                context,
              );
              if (!copiedLocally) {
                await copyFileStreaming(env, reader, tmpPath, context);
              }
              const renamed = await env.renameFile(tmpPath, sharePath, context);
              if (!renamed.ok) {
                throw new Error(renamed.error.message || "Failed to finalize shared file.");
              }
            } catch (error) {
              await env.remove(tmpPath, { force: true }, context).catch(() => undefined);
              return {
                output: [
                  {
                    type: "text",
                    text: `Failed to copy file to ~/.pi/share: ${error instanceof Error ? error.message : String(error)}`,
                  },
                ],
                isError: true,
              };
            }
          }

          const url = await buildSharedFileUrl({
            projectId: mediaCtx.projectId,
            grantId: meta.grantId,
            hash,
            filename,
            mediaKey: mediaCtx.mediaKey,
          });

          const structured: JsonObject = {
            url,
            sharePath,
            filename,
            mimeType,
            bytes: info.size,
            hash,
          };

          const details: JsonValue = {
            filename,
            mimeType,
            bytes: info.size,
            hash,
            sharePath,
          };

          return {
            output: [{ type: "text", text: url }],
            structuredOutput: structured,
            details,
          };
        } finally {
          await reader.close(context).catch(() => undefined);
        }
      },
    }),
    {
      snippet: "Copy a file into ~/.pi/share and return a shareable HTTPS URL",
      guidelines: [
        "Use share_file to publish images or files from the workspace as HTTPS URLs for Markdown (![description](url) for images, [filename](url) for downloads) or MCP tools.",
      ],
    },
  );
}

export function createConversationMediaExtension(
  getMediaContext: () => ConversationMediaContext,
): Extension {
  return defineExtension({
    name: "conversation-media",
    tools: [createReadConversationTool(getMediaContext), createShareFileTool(getMediaContext)],
  });
}
