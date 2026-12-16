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
import { arr, bool, int, lit, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

import {
  buildEntryMediaUrl,
  decodeBase64ToBytes,
  encodeUtf8ToBase64,
  listEntryMediaBlocks,
  MAX_SAVED_MEDIA_BASE64_CHARACTERS,
  MEDIA_ENTRY_KIND,
  sanitizeMediaFilename,
} from "./media.ts";

export interface ConversationMediaContext {
  readonly projectId: string | undefined;
  readonly origin: string;
  readonly mediaKey: CryptoKey;
}

const MAX_LIST_LIMIT = 50;
const DEFAULT_LIST_LIMIT = 20;
const MAX_BASE64_LIMIT = 4;
const SCAN_PAGE_SIZE = 100;
const MAX_SCANNED_ENTRIES = 1_000;
const DEFAULT_LIST_TEXT_CHARS = 4_000;
const DEFAULT_SINGLE_TEXT_CHARS = 50_000;
const MAX_TEXT_CHARS_CAP = 100_000;

const MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const DATA_URL_BASE64_RE = /^data:([^;,\s]+)(?:;[^,\s]*)?;base64,([\s\S]+)$/i;

type ReadEntryRole = "user" | "assistant" | "tool" | "media" | "system";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeMimeType(raw: string): string | null {
  const base = (raw.split(";")[0] ?? "").trim().toLowerCase();
  if (base.length === 0 || base.length > 128 || !MIME_TYPE_RE.test(base)) {
    return null;
  }
  return base;
}

function classifyEntryRole(entry: EntryRecord): ReadEntryRole | null {
  if (entry.kind === MEDIA_ENTRY_KIND) return "media";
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
      oneOf(["all", "user", "assistant", "tool", "media"], {
        description:
          "Filter by entry role (default: all). 'media' matches files saved via save_to_url.",
      }),
    ),
    hasMedia: opt(
      bool({ description: "When true, only return entries that contain images or saved files." }),
    ),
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
  role: oneOf(["user", "assistant", "tool", "media", "system"]),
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
      "Read committed entries and media (images or saved files) from the current conversation's visible history, including verbatim entries before compaction. Returns media as URLs by default, or as base64 image/file objects (mediaFormat: 'base64') ready to pass into models.generateImages(), models.classify(), or MCP tools.",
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
              origin: mediaCtx.origin,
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

// --- save_to_url tool ---

const saveToUrlParameters = obj(
  {
    data: str({
      description:
        "Payload to save: base64 string (raw base64 or data:<mime>;base64,... URL) when encoding is 'base64' (default), or plain UTF-8 text when encoding is 'utf8'.",
    }),
    mimeType: opt(
      str({
        description:
          "MIME type (e.g. 'image/png', 'image/webp', 'text/csv', 'application/pdf'). Optional only if data is a data URL carrying a MIME type.",
      }),
    ),
    encoding: opt(
      oneOf(["base64", "utf8"], {
        description:
          "Encoding of data (default: 'base64'). Use 'utf8' for generated text/CSV/JSON/Markdown files.",
      }),
    ),
    filename: opt(
      str({
        description:
          "Optional filename (e.g. 'result.png', 'report.csv') used for the URL extension and download filename.",
      }),
    ),
  },
  { open: true },
);

const saveToUrlOutputSchema = obj({
  url: str(),
  entryId: int(),
  index: int(),
  mimeType: str(),
  bytes: int(),
  filename: opt(str()),
});

function createSaveToUrlTool(getMediaContext: () => ConversationMediaContext) {
  return defineTool({
    name: "save_to_url",
    description:
      "Persist an image, binary payload, or text file into the conversation and return a stable HTTPS URL. Accepts image blocks directly (e.g. from models.generateImages() or fetch) as well as arbitrary files (CSV, JSON, PDF, ZIP, etc.). Use the returned URL in Markdown (![description](url) for images, [filename](url) for downloads) or pass it to MCP tools.",
    parameters: saveToUrlParameters,
    structuredOutputSchema: saveToUrlOutputSchema,
    callers: ["tools"],
    execute: async (args, api, context): Promise<ToolExecutionResult> => {
      const mediaCtx = getMediaContext();
      if (!mediaCtx.projectId) {
        return {
          output: [{ type: "text", text: "Project is not initialized." }],
          isError: true,
        };
      }

      const encoding = args.encoding ?? "base64";
      let rawMimeType = args.mimeType;
      let cleanBase64: string;
      let byteLength: number;

      if (encoding === "utf8") {
        if (args.data.length === 0) {
          return {
            output: [{ type: "text", text: "data must not be empty." }],
            isError: true,
          };
        }
        cleanBase64 = encodeUtf8ToBase64(args.data);
        if (cleanBase64.length > MAX_SAVED_MEDIA_BASE64_CHARACTERS) {
          return {
            output: [
              {
                type: "text",
                text: `File exceeds maximum size limit (${Math.floor(((MAX_SAVED_MEDIA_BASE64_CHARACTERS * 3) / 4 / 1024 / 1024) * 10) / 10} MiB).`,
              },
            ],
            isError: true,
          };
        }
        byteLength = new TextEncoder().encode(args.data).byteLength;
        rawMimeType ??= "text/plain";
      } else {
        let base64Input = args.data.trim();
        const dataUrlMatch = DATA_URL_BASE64_RE.exec(base64Input);
        if (dataUrlMatch !== null) {
          rawMimeType ??= dataUrlMatch[1];
          base64Input = dataUrlMatch[2] ?? "";
        }
        cleanBase64 = base64Input.replace(/\s+/g, "");
        if (cleanBase64.length === 0) {
          return {
            output: [{ type: "text", text: "data must not be empty." }],
            isError: true,
          };
        }
        if (cleanBase64.length > MAX_SAVED_MEDIA_BASE64_CHARACTERS) {
          return {
            output: [
              {
                type: "text",
                text: `File exceeds maximum size limit (~${Math.floor(((MAX_SAVED_MEDIA_BASE64_CHARACTERS * 3) / 4 / 1024 / 1024) * 10) / 10} MiB).`,
              },
            ],
            isError: true,
          };
        }
        const decoded = decodeBase64ToBytes(cleanBase64);
        if (decoded === null || decoded.byteLength === 0) {
          return {
            output: [{ type: "text", text: "Invalid base64 data." }],
            isError: true,
          };
        }
        byteLength = decoded.byteLength;
      }

      if (rawMimeType === undefined) {
        return {
          output: [{ type: "text", text: "mimeType is required when data is not a data URL." }],
          isError: true,
        };
      }
      const mimeType = normalizeMimeType(rawMimeType);
      if (mimeType === null) {
        return {
          output: [{ type: "text", text: `Invalid mimeType: ${rawMimeType}` }],
          isError: true,
        };
      }

      const filename = sanitizeMediaFilename(args.filename);
      const entryData: JsonObject = {
        mimeType,
        data: cleanBase64,
        bytes: byteLength,
        ...(filename === undefined ? {} : { filename }),
      };

      const entry = await api.commit(
        (tx) =>
          tx.appendEntry(api.conversationId, {
            kind: MEDIA_ENTRY_KIND,
            data: entryData,
          }),
        context,
      );

      const url = await buildEntryMediaUrl({
        origin: mediaCtx.origin,
        projectId: mediaCtx.projectId,
        entryId: entry.id,
        index: 0,
        mimeType,
        ...(filename === undefined ? {} : { filename }),
        mediaKey: mediaCtx.mediaKey,
      });

      const structured: JsonObject = {
        url,
        entryId: entry.id,
        index: 0,
        mimeType,
        bytes: byteLength,
        ...(filename === undefined ? {} : { filename }),
      };

      const details: JsonValue = {
        entryId: entry.id,
        mimeType,
        bytes: byteLength,
        ...(filename === undefined ? {} : { filename }),
      };

      return {
        output: [{ type: "text", text: url }],
        structuredOutput: structured,
        details,
      };
    },
  });
}

export function createConversationMediaExtension(
  getMediaContext: () => ConversationMediaContext,
): Extension {
  return defineExtension({
    name: "conversation-media",
    tools: [createReadConversationTool(getMediaContext), createSaveToUrlTool(getMediaContext)],
  });
}
