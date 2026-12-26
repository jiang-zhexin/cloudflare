import type { Op } from "@earendil-works/chord/delta";
import type { ConversationView, Cursor, EntryRecord } from "@earendil-works/pi-durable";
import { DEFAULT_IMAGE_LIMITS } from "@earendil-works/pi-durable/tools";
import * as v from "valibot";

export const ROOT_CONVERSATION_ID = 1;
export const BUILTIN_SANDBOX_ENV_ID = "builtin:sandbox";
export const BUILTIN_SANDBOX_ALIAS = "云端沙盒";
export const BUILTIN_SANDBOX_HOST_NAME = "Alpine Linux (Unkernel)";
export const BUILTIN_SANDBOX_DEFAULT_HOME = "/home/user";
export const BUILTIN_SANDBOX_DEFAULT_CWD = BUILTIN_SANDBOX_DEFAULT_HOME;
export const MAX_PROMPT_CHARACTERS = 100_000;
export const MAX_BASH_COMMAND_CHARACTERS = 32_000;
export const MAX_FILE_SEARCH_QUERY_CHARACTERS = 512;
export const MAX_FILE_SEARCH_LIMIT = 50;
/** Aligned with Cloudflare Workers default HTTP request body limit (100 MiB). */
export const MAX_ENV_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_ENTRY_PAGE = 100;
export const DEFAULT_INITIAL_WINDOW_ENTRIES = 20;
export const MAX_WINDOW_ENTRIES = 40;

export const SUPPORTED_PROMPT_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;

export type PromptImageMimeType = (typeof SUPPORTED_PROMPT_IMAGE_MIME_TYPES)[number];

/** Matches pi-durable's DEFAULT_IMAGE_LIMITS.maxBytes (4.5 MiB). */
export const MAX_PROMPT_IMAGE_BASE64_CHARACTERS = DEFAULT_IMAGE_LIMITS.maxBytes;
// Application budget for Base64 (ASCII), leaving room for text and metadata in an 8 MB SQLite row.
// https://developers.cloudflare.com/durable-objects/platform/limits/
export const MAX_PROMPT_IMAGES_TOTAL_BASE64_CHARACTERS = 6_000_000;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const SCOPED_MODEL_TYPES = ["chat", "classifier", "image"] as const;

export type ScopedModelType = (typeof SCOPED_MODEL_TYPES)[number];

export interface ScopedModelRef {
  readonly provider: string;
  readonly modelId: string;
  readonly type?: ScopedModelType;
}

export function normalizeScopedModelType(type: ScopedModelType | undefined): ScopedModelType {
  return type ?? "chat";
}

export function isScopedModelType(value: unknown): value is ScopedModelType {
  return typeof value === "string" && (SCOPED_MODEL_TYPES as readonly string[]).includes(value);
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

const positiveInt = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(Number.MAX_SAFE_INTEGER),
);
// PiSessionClient generates UUIDs for command correlation and idempotent receipts.
const requestIdSchema = v.pipe(v.string(), v.uuid());
const requiredText = v.pipe(v.string(), v.trim(), v.minLength(1));
const modelRefSchema = v.object({
  provider: requiredText,
  modelId: requiredText,
});
const envCwdSchema = v.pipe(v.string(), v.trim());
export const thinkingLevelSchema = v.picklist(THINKING_LEVELS);

const promptWhenBusySchema = v.picklist(["steer", "followUp"]);
export type PromptWhenBusy = v.InferOutput<typeof promptWhenBusySchema>;

export const promptImageSchema = v.object({
  mimeType: v.picklist(SUPPORTED_PROMPT_IMAGE_MIME_TYPES),
  data: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(MAX_PROMPT_IMAGE_BASE64_CHARACTERS),
    // Standard Base64 alphabet and padding (RFC 4648 §4).
    v.regex(/^[A-Za-z0-9+/]+={0,2}$/, "Invalid base64 image data"),
  ),
});

export type PromptImageInput = v.InferOutput<typeof promptImageSchema>;

export const promptImagesSchema = v.pipe(
  v.array(promptImageSchema),
  v.check(
    (images) =>
      images.reduce((sum, img) => sum + img.data.length, 0) <=
      MAX_PROMPT_IMAGES_TOTAL_BASE64_CHARACTERS,
    "图片总大小超过单条消息限制，请减少图片数量或降低图片分辨率。",
  ),
);

export function isSupportedPromptImageMimeType(value: string): value is PromptImageMimeType {
  return (SUPPORTED_PROMPT_IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

const clientCommandSchema = v.pipe(
  v.variant("type", [
    v.object({
      type: v.literal("conversation.open"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
    }),
    v.object({
      type: v.literal("conversation.detach"),
      requestId: requestIdSchema,
    }),
    v.object({
      type: v.literal("conversation.rename"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
      title: requiredText,
    }),
    v.object({
      type: v.literal("conversation.delete"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
      cascade: v.optional(v.boolean()),
    }),
    v.object({
      type: v.literal("conversation.fork"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
      atEntryId: v.optional(positiveInt),
      beforeEntryId: v.optional(positiveInt),
      mode: v.picklist(["branch", "fork"]),
      title: v.optional(requiredText),
      initialPrompt: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(MAX_PROMPT_CHARACTERS))),
      initialImages: v.optional(promptImagesSchema),
      resetEnv: v.optional(v.boolean()),
    }),
    v.object({
      type: v.literal("conversation.tree"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
    }),
    v.object({
      type: v.literal("conversation.entries"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
      minEntryId: v.optional(positiveInt),
      maxEntryId: v.optional(positiveInt),
      order: v.optional(v.picklist(["ascending", "descending"])),
      limit: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_ENTRY_PAGE)),
    }),
    v.object({
      type: v.literal("prompt.submit"),
      requestId: requestIdSchema,
      whenBusy: v.optional(promptWhenBusySchema, "steer"),
      conversationId: v.optional(positiveInt),
      model: v.optional(modelRefSchema),
      thinkingLevel: v.optional(thinkingLevelSchema),
      envGrantId: v.optional(requiredText),
      envCwd: v.optional(v.nullable(envCwdSchema)),
      content: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(MAX_PROMPT_CHARACTERS))),
      images: v.optional(promptImagesSchema),
    }),
    v.object({
      type: v.literal("conversation.env"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
      envGrantId: requiredText,
      envCwd: v.optional(v.nullable(envCwdSchema)),
    }),
    v.object({
      type: v.literal("conversation.model"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
      model: modelRefSchema,
    }),
    v.object({
      type: v.literal("conversation.thinking"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
      thinkingLevel: thinkingLevelSchema,
    }),
    v.object({
      type: v.literal("conversation.withdraw"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
      submissionId: positiveInt,
    }),
    v.object({
      type: v.literal("conversation.takeReturn"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
    }),
    v.object({
      type: v.literal("conversation.abort"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
    }),
    v.object({
      type: v.literal("conversation.compact"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
    }),
    v.object({
      type: v.literal("env.fileSearch"),
      requestId: requestIdSchema,
      conversationId: v.optional(positiveInt),
      envGrantId: v.optional(requiredText),
      envCwd: v.optional(v.nullable(envCwdSchema)),
      query: v.pipe(v.string(), v.maxLength(MAX_FILE_SEARCH_QUERY_CHARACTERS)),
      limit: v.optional(
        v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_FILE_SEARCH_LIMIT)),
      ),
    }),
    v.object({
      type: v.literal("bash.exec"),
      requestId: requestIdSchema,
      conversationId: v.optional(positiveInt),
      model: v.optional(modelRefSchema),
      thinkingLevel: v.optional(thinkingLevelSchema),
      envGrantId: v.optional(requiredText),
      envCwd: v.optional(v.nullable(envCwdSchema)),
      command: v.pipe(
        v.string(),
        v.trim(),
        v.minLength(1),
        v.maxLength(MAX_BASH_COMMAND_CHARACTERS),
      ),
      excludeFromContext: v.boolean(),
    }),
    v.object({
      type: v.literal("bash.abort"),
      requestId: requestIdSchema,
      conversationId: positiveInt,
    }),
  ]),
  v.check(
    (command) =>
      command.type !== "prompt.submit" ||
      (command.content?.length ?? 0) > 0 ||
      (command.images?.length ?? 0) > 0,
    "请输入消息内容或添加至少一张图片。",
  ),
);

export type ClientCommand = v.InferOutput<typeof clientCommandSchema>;

export class InvalidClientCommand extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidClientCommand";
  }
}

export function parseClientCommand(raw: string): ClientCommand {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new InvalidClientCommand("Command frame must be valid JSON");
  }
  const result = v.safeParse(clientCommandSchema, json);
  if (!result.success) {
    throw new InvalidClientCommand(result.issues[0]?.message ?? "Invalid command frame");
  }
  return result.output;
}

export interface ConversationParentRef {
  readonly conversationId: number;
  readonly at: number;
}

export interface ProjectEnvGrantSummary {
  readonly id: string;
  readonly hostId: string;
  readonly alias: string;
  readonly hostName: string;
  readonly defaultCwd: string;
  readonly grantedBy: string;
  readonly grantedByName: string;
  readonly online: boolean;
  readonly kind?: "agent" | "ssh";
  readonly os?: string;
  readonly arch?: string;
  readonly builtin?: boolean;
}

export const SCHEDULE_REPORT_ENTRY_KIND = "app.schedule-report";
export const SCHEDULE_TRIGGER_ENTRY_KIND = "app.schedule-trigger";
export const USER_BASH_ENTRY_KIND = "app.user-bash";

export type ScheduleReportLevel = "info" | "error";

export type ScheduleReportEntryData = {
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly level: ScheduleReportLevel;
  readonly message: string;
  readonly runSeq?: number;
  readonly at: number;
};

export type ScheduleTriggerEntryData = {
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly runSeq: number;
  readonly at: number;
};

export type UserBashEntryData = {
  readonly requestId?: string;
  readonly command: string;
  readonly output: string;
  readonly exitCode?: number;
  readonly cancelled?: boolean;
  readonly truncated?: boolean;
  readonly fullOutputPath?: string;
  readonly error?: string;
  readonly excludeFromContext: boolean;
  readonly username: string;
  readonly cwd: string;
  readonly at: number;
  readonly durationMs: number;
};

export interface FileSearchMatchItem {
  readonly path: string;
  readonly dir: boolean;
  readonly marks?: readonly number[];
}

export interface FileSearchResultPayload {
  readonly matches: readonly FileSearchMatchItem[];
  readonly complete: boolean;
  readonly truncated: boolean;
}

export interface ActiveUserBashState {
  readonly requestId: string;
  readonly command: string;
  readonly excludeFromContext: boolean;
  readonly username: string;
  readonly cwd: string;
  readonly startedAt: number;
  readonly output: string;
  readonly droppedLines?: number;
  readonly droppedBytes?: number;
}

export interface ConversationSummary {
  readonly id: number;
  readonly title?: string;
  readonly parent?: ConversationParentRef;
  readonly rootId: number;
  readonly standalone?: boolean;
  readonly envGrantId: string;
  readonly envCwd?: string;
}

export interface ConversationTreeNode {
  readonly id: string;
  readonly entryId: number;
  readonly forkAtEntryId: number;
  readonly conversationId: number;
  readonly role: "user" | "assistant" | "system";
  readonly speaker: string;
  readonly preview: string;
  readonly replyPreview?: string;
  readonly replyEntryId?: number;
  readonly toolCount?: number;
  readonly model?: string;
  readonly timestamp?: number;
  readonly isForkPoint?: boolean;
}

/** A compaction marker can sit inside a turn. At that exact entry the marker wins. */
export function findForkNode(nodes: readonly ConversationTreeNode[], at: number) {
  return nodes.findLast((node) => node.entryId <= at && at <= node.forkAtEntryId);
}

export interface ConversationTreeBranch {
  readonly id: number;
  readonly title?: string;
  readonly parent?: ConversationParentRef;
  readonly isRunning: boolean;
  readonly viewers: readonly string[];
  readonly ownEntryCount: number;
  readonly nodes: readonly ConversationTreeNode[];
}

export interface ConversationTreeSnapshot {
  readonly rootId: number;
  readonly rootTitle?: string;
  readonly branches: readonly ConversationTreeBranch[];
}

export type MediaImageRef =
  | {
      readonly kind: "entry";
      readonly entryId: number;
      readonly index: number;
      readonly token: string;
    }
  | {
      readonly kind: "inbox";
      readonly conversationId: number;
      readonly submissionId: number;
      readonly index: number;
      readonly token: string;
    };

export interface ProtocolError {
  readonly code: string;
  readonly message: string;
}

export interface EntryPageResult {
  readonly items: readonly EntryRecord[];
  readonly next?: Cursor;
}

export type ReturnedInput = { text: string; images: PromptImageInput[] };

export type CommandResult =
  | {
      readonly type: "command.result";
      readonly command: ClientCommand["type"];
      readonly requestId: string;
      readonly ok: true;
      readonly conversationId?: number;
      readonly watchId?: number;
      readonly submissionId?: number;
      readonly returned?: ReturnedInput;
      readonly page?: EntryPageResult;
      readonly tree?: ConversationTreeSnapshot;
      readonly fileSearch?: FileSearchResultPayload;
    }
  | {
      readonly type: "command.result";
      readonly command: ClientCommand["type"];
      readonly requestId: string;
      readonly ok: false;
      readonly error: ProtocolError;
    };

export type ServerEvent =
  | { readonly type: "session.ops"; readonly conversationId?: number; readonly ops: readonly Op[] }
  | {
      readonly type: "session.snapshot";
      readonly protocol?: 2;
      readonly conversations: readonly ConversationSummary[];
      readonly envGrants: readonly ProjectEnvGrantSummary[];
      readonly defaultEnvGrantId: string;
      readonly defaultThinkingLevel: ThinkingLevel;
    }
  | {
      readonly type: "conversation.view";
      readonly conversationId: number;
      readonly watchId: number;
      readonly view: ConversationView;
    }
  | {
      readonly type: "conversation.ops";
      readonly conversationId: number;
      readonly watchId: number;
      readonly ops: readonly Op[];
    }
  | {
      readonly type: "conversation.deleted";
      readonly conversationId: number;
    }
  | {
      readonly type: "bash.status";
      readonly conversationId: number;
      readonly active: ActiveUserBashState | null;
    }
  | { readonly type: "returns.available"; readonly conversationId: number }
  | CommandResult
  | {
      readonly type: "error";
      readonly error: ProtocolError;
    };
