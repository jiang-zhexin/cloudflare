import type { Op } from "@earendil-works/chord/delta";
import type { ConversationView, Cursor, EntryRecord } from "@earendil-works/pi-durable";
import * as v from "valibot";

export const ROOT_CONVERSATION_ID = 1;
export const MAX_PROMPT_CHARACTERS = 100_000;
export const MAX_CONVERSATION_TITLE_CHARACTERS = 100;
export const MAX_REQUEST_ID_CHARACTERS = 256;
export const MAX_ENTRY_PAGE = 100;
export const MAX_CLIENT_FRAME_CHARACTERS =
  MAX_PROMPT_CHARACTERS * 6 + MAX_REQUEST_ID_CHARACTERS + 1024;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const positiveInt = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(Number.MAX_SAFE_INTEGER),
);
const requestIdSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(MAX_REQUEST_ID_CHARACTERS),
);
const modelRefSchema = v.object({
  provider: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
  modelId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256)),
});
const thinkingLevelSchema = v.picklist(THINKING_LEVELS);

const clientCommandSchema = v.variant("type", [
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
    title: v.pipe(
      v.string(),
      v.trim(),
      v.minLength(1),
      v.maxLength(MAX_CONVERSATION_TITLE_CHARACTERS),
    ),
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
    title: v.optional(
      v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(MAX_CONVERSATION_TITLE_CHARACTERS)),
    ),
    initialPrompt: v.optional(
      v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(MAX_PROMPT_CHARACTERS)),
    ),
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
    conversationId: v.optional(positiveInt),
    model: v.optional(modelRefSchema),
    thinkingLevel: v.optional(thinkingLevelSchema),
    content: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(MAX_PROMPT_CHARACTERS)),
  }),
  v.object({
    type: v.literal("conversation.thinking"),
    requestId: requestIdSchema,
    conversationId: positiveInt,
    thinkingLevel: thinkingLevelSchema,
  }),
  v.object({
    type: v.literal("conversation.abort"),
    requestId: requestIdSchema,
    conversationId: positiveInt,
  }),
]);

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

export interface ConversationSummary {
  readonly id: number;
  readonly title?: string;
  readonly parent?: ConversationParentRef;
  readonly rootId: number;
  readonly standalone?: boolean;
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

export interface ProtocolError {
  readonly code: string;
  readonly message: string;
}

export interface EntryPageResult {
  readonly items: readonly EntryRecord[];
  readonly next?: Cursor;
}

export type CommandResult =
  | {
      readonly type: "command.result";
      readonly command: ClientCommand["type"];
      readonly requestId: string;
      readonly ok: true;
      readonly conversationId?: number;
      readonly submissionId?: number;
      readonly page?: EntryPageResult;
      readonly tree?: ConversationTreeSnapshot;
    }
  | {
      readonly type: "command.result";
      readonly command: ClientCommand["type"];
      readonly requestId: string;
      readonly ok: false;
      readonly error: ProtocolError;
    };

export type ServerEvent =
  | {
      readonly type: "session.snapshot";
      readonly conversations: readonly ConversationSummary[];
    }
  | {
      readonly type: "conversation.view";
      readonly conversationId: number;
      readonly view: ConversationView;
    }
  | {
      readonly type: "conversation.ops";
      readonly conversationId: number;
      readonly ops: readonly Op[];
    }
  | {
      readonly type: "conversation.deleted";
      readonly conversationId: number;
    }
  | CommandResult
  | {
      readonly type: "error";
      readonly error: ProtocolError;
    };
