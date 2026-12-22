import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import type {
  AssistantMessage,
  Message,
  ModelThinkingLevel,
  ToolCall,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type {
  AgentState,
  ConversationView,
  EntryRecord,
  InboxState,
  LiveState,
  ModelRef,
  NestedToolSlot,
  ToolSlot,
  UsageState,
} from "@earendil-works/pi-durable";
import type { CodemodeNestedCall } from "@earendil-works/pi-durable/codemode";

import {
  BUILTIN_SANDBOX_ENV_ID,
  isSupportedPromptImageMimeType,
  SCHEDULE_REPORT_ENTRY_KIND,
  SCHEDULE_TRIGGER_ENTRY_KIND,
  USER_BASH_ENTRY_KIND,
  type ActiveUserBashState,
  type ConversationSummary,
  type ConversationTreeSnapshot,
  type MediaImageRef,
  type ProjectEnvGrantSummary,
  type PromptImageMimeType,
  type PromptWhenBusy,
  type ScheduleReportEntryData,
  type ScheduleReportLevel,
  type ScheduleTriggerEntryData,
  type ServerEvent,
  type ThinkingLevel,
  type UserBashEntryData,
} from "@/shared/protocol.ts";

import { formatErrorMessage } from "./error-format.ts";

export const COMPACTION_KEEP_RECENT_TOKENS = 20_000;

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "closed";

export type ToolCallStatus =
  | "pending"
  | "running"
  | "sleeping"
  | "waiting"
  | "ok"
  | "error"
  | "cancelled";

export interface ToolCallView {
  readonly callId: string;
  readonly name: string;
  readonly status: ToolCallStatus;
  readonly args?: unknown;
  readonly subject?: NonNullable<CodemodeNestedCall["subject"]>;
  readonly durationMs?: number;
  readonly error?: string;
  readonly output?: string;
  readonly images?: readonly ChatMessageImage[];
  readonly isError?: boolean;
  readonly nestedCalls?: readonly ToolCallView[];
}

export interface ThinkingView {
  readonly text: string;
  readonly redacted?: boolean;
  readonly active?: boolean;
  readonly tokens?: number;
  readonly level?: ModelThinkingLevel;
}

export interface InlineBranchGroup {
  readonly forkAtEntryId: number;
  readonly parentConversationId: number;
  readonly branches: readonly ConversationSummary[];
  readonly activeIndex: number;
}

export interface ForkBoundaryInfo {
  readonly fromConversationId: number;
  readonly fromLabel: string;
}

export interface SidebarTreeItem {
  readonly root: ConversationSummary;
  readonly branchCount: number;
  readonly latestBranchId: number;
  readonly isActive: boolean;
  readonly parentLabel?: string;
}

export interface ChatMessageImage {
  readonly mimeType: PromptImageMimeType;
  readonly data?: string;
  readonly mediaRef?: MediaImageRef;
}

export interface CachedConversationEntries {
  readonly entries: readonly EntryRecord[];
  readonly oldestLoadedId: number | null;
  readonly newestEntryId: number | null;
  readonly hasOlder: boolean;
}

export interface UsageTotals {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly reasoning: number;
  readonly totalTokens: number;
  readonly costTotal: number;
  readonly hasProviderCost: boolean;
  readonly allProviderCost: boolean;
}

export interface ModelUsageRow extends UsageTotals {
  readonly key: string;
  readonly provider: string;
  readonly modelId: string;
}

export interface ConversationUsageSummary {
  readonly totals: UsageTotals;
  readonly models: readonly ModelUsageRow[];
  readonly hasUsage: boolean;
  readonly cacheHitRate?: number;
}

export type CompactionSource = "manual" | "threshold" | "overflow";

export interface CompactionView {
  readonly source: CompactionSource;
  readonly sourceLabel: string;
  readonly summary: string;
  readonly preview?: string;
}

export interface ScheduleReportView {
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly level: ScheduleReportLevel;
  readonly message: string;
  readonly runSeq?: number;
}

export interface ContextUsageInfo {
  readonly tokens: number;
  readonly contextWindow?: number;
  readonly ratio?: number;
  readonly compacted: boolean;
  readonly compacting: boolean;
  readonly compactionFailure?: string;
}

export interface ChatMessageItem {
  readonly key: string;
  readonly entryId?: number;
  readonly turnEndEntryId?: number;
  readonly sourceConversationId?: number;
  readonly canForkAfter?: boolean;
  readonly canEditBranch?: boolean;
  readonly forkBoundary?: ForkBoundaryInfo;
  readonly branchGroup?: InlineBranchGroup;
  readonly role: "user" | "assistant" | "system";
  readonly speaker: string;
  readonly text: string;
  readonly images?: readonly ChatMessageImage[];
  readonly thinking?: ThinkingView;
  readonly compaction?: CompactionView;
  readonly scheduleReport?: ScheduleReportView;
  readonly userBashRequestId?: string;
  readonly toolCalls?: readonly ToolCallView[];
  readonly errorDetail?: string;
  readonly timestamp?: number;
  readonly streaming?: boolean;
  readonly queueMode?: PromptWhenBusy;
  readonly isError?: boolean;
  readonly meta?: string;
}

export interface SessionSnapshotState {
  readonly connection: ConnectionStatus;
  readonly conversations: readonly ConversationSummary[];
  readonly envGrants: readonly ProjectEnvGrantSummary[];
  readonly defaultEnvGrantId: string;
  readonly defaultThinkingLevel: ThinkingLevel | undefined;
  readonly activeConversationId: number | null;
  readonly pendingConversationId: number | null;
  readonly view: ConversationView | null;
  readonly olderEntries: readonly EntryRecord[];
  readonly oldestLoadedId: number | null;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly tree: ConversationTreeSnapshot | null;
  readonly treeLoading: boolean;
  readonly activeBash: ActiveUserBashState | null;
  readonly error: string | null;
}

export function createInitialSessionState(
  initialConversationId: number | null = null,
): SessionSnapshotState {
  return {
    connection: "connecting",
    conversations: [],
    envGrants: [],
    defaultEnvGrantId: BUILTIN_SANDBOX_ENV_ID,
    defaultThinkingLevel: undefined,
    activeConversationId: null,
    pendingConversationId: initialConversationId,
    view: null,
    olderEntries: [],
    oldestLoadedId: null,
    hasOlder: false,
    loadingOlder: false,
    tree: null,
    treeLoading: false,
    activeBash: null,
    error: null,
  };
}

export function formatConversationLabel(conv: ConversationSummary): string {
  return conv.title?.trim() || `对话 #${conv.id}`;
}

export function deriveSidebarTrees(
  conversations: readonly ConversationSummary[],
  activeConversationId: number | null,
): readonly SidebarTreeItem[] {
  const byId = new Map<number, ConversationSummary>();
  const groups = new Map<number, ConversationSummary[]>();

  for (const conv of conversations) {
    byId.set(conv.id, conv);
    const list = groups.get(conv.rootId);
    if (list) list.push(conv);
    else groups.set(conv.rootId, [conv]);
  }

  const items: SidebarTreeItem[] = [];
  for (const [rootId, members] of groups) {
    const ordered = members.toSorted((a, b) => a.id - b.id);
    const root = byId.get(rootId) ?? ordered[0];
    if (root === undefined) continue;
    const latest = ordered.at(-1) ?? root;
    const isActive =
      activeConversationId !== null && ordered.some((item) => item.id === activeConversationId);

    let parentLabel: string | undefined;
    if (root.standalone && root.parent !== undefined) {
      const parentConv = byId.get(root.parent.conversationId);
      const parentRoot = parentConv ? (byId.get(parentConv.rootId) ?? parentConv) : undefined;
      if (parentRoot !== undefined) {
        parentLabel = formatConversationLabel(parentRoot);
      }
    }

    items.push({
      root,
      branchCount: ordered.length,
      latestBranchId: latest.id,
      isActive,
      ...(parentLabel === undefined ? {} : { parentLabel }),
    });
  }

  return items.toSorted((a, b) => b.latestBranchId - a.latestBranchId);
}

function isValidMediaImageRef(value: unknown): value is MediaImageRef {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.token !== "string" || record.token.length !== 32) return false;
  if (record.kind === "entry") {
    return (
      typeof record.entryId === "number" &&
      Number.isSafeInteger(record.entryId) &&
      record.entryId > 0 &&
      typeof record.index === "number" &&
      Number.isSafeInteger(record.index) &&
      record.index >= 0
    );
  }
  if (record.kind === "inbox") {
    return (
      typeof record.conversationId === "number" &&
      Number.isSafeInteger(record.conversationId) &&
      record.conversationId > 0 &&
      typeof record.submissionId === "number" &&
      Number.isSafeInteger(record.submissionId) &&
      record.submissionId > 0 &&
      typeof record.index === "number" &&
      Number.isSafeInteger(record.index) &&
      record.index >= 0
    );
  }
  return false;
}

function extractUserContent(content: UserMessage["content"]): {
  readonly rawText: string;
  readonly images: readonly ChatMessageImage[];
} {
  if (typeof content === "string") return { rawText: content, images: [] };
  const textParts: string[] = [];
  const images: ChatMessageImage[] = [];
  for (const block of content) {
    if (block.type === "text") {
      textParts.push(block.text);
    } else if (block.type === "image" && isSupportedPromptImageMimeType(block.mimeType)) {
      const rawRef = (block as { readonly mediaRef?: unknown }).mediaRef;
      const mediaRef = isValidMediaImageRef(rawRef) ? rawRef : undefined;
      const data = typeof block.data === "string" && block.data.length > 0 ? block.data : undefined;
      if (mediaRef !== undefined || data !== undefined) {
        images.push({
          mimeType: block.mimeType,
          ...(data === undefined ? {} : { data }),
          ...(mediaRef === undefined ? {} : { mediaRef }),
        });
      }
    }
  }
  return { rawText: textParts.join("\n"), images };
}

const CODEMODE_OUTPUT_HEADER_RE = /^Script (?:completed|failed)\nWall time [^\n]+\nOutput:\n$/;
const CODEMODE_NO_ENV_IMAGE_SAVE_RE =
  /^\[Image \([^)\n]+\) could not be saved: no execution environment\]$/;

function extractImageBlock(block: {
  readonly type: "image";
  readonly mimeType: string;
  readonly data: string;
}): ChatMessageImage | null {
  if (!isSupportedPromptImageMimeType(block.mimeType)) return null;
  const rawRef = (block as { readonly mediaRef?: unknown }).mediaRef;
  const mediaRef = isValidMediaImageRef(rawRef) ? rawRef : undefined;
  const data = typeof block.data === "string" && block.data.length > 0 ? block.data : undefined;
  if (mediaRef === undefined && data === undefined) return null;
  return {
    mimeType: block.mimeType,
    ...(data === undefined ? {} : { data }),
    ...(mediaRef === undefined ? {} : { mediaRef }),
  };
}

function extractToolResultContent(
  content: ToolResultMessage["content"],
  toolName?: string,
): { readonly text: string; readonly images: readonly ChatMessageImage[] } {
  const isCodemode = toolName === "codemode";
  const blocks =
    isCodemode && content[0]?.type === "text" && CODEMODE_OUTPUT_HEADER_RE.test(content[0].text)
      ? content.slice(1)
      : content;

  const textParts: string[] = [];
  const images: ChatMessageImage[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      const cleaned = isCodemode
        ? block.text
            .split("\n")
            .filter((line) => !CODEMODE_NO_ENV_IMAGE_SAVE_RE.test(line))
            .join("\n")
            .trim()
        : block.text;
      if (cleaned.length > 0) {
        textParts.push(cleaned);
      }
    } else {
      const extracted = extractImageBlock(block);
      if (extracted !== null) {
        images.push(extracted);
      } else {
        textParts.push(`[图片: ${block.mimeType}]`);
      }
    }
  }
  return {
    text: textParts.join("\n").trim(),
    images,
  };
}

function parseAttributedUserText(raw: string): { speaker: string; text: string } {
  const match = /^\[([^\]\n]+)\](?:\n([\s\S]*))?$/.exec(raw);
  if (!match) return { speaker: "用户", text: raw };
  return { speaker: match[1] ?? "用户", text: match[2] ?? "" };
}

function extractAssistantContent(
  message: AssistantMessage,
  isStreaming: boolean,
): {
  readonly text: string;
  readonly thinking?: ThinkingView;
  readonly errorDetail?: string;
  readonly toolCalls: readonly ToolCall[];
} {
  const parts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: ToolCall[] = [];
  let hasRedactedThinking = false;
  let lastBlockType: AssistantMessage["content"][number]["type"] | undefined;

  for (const block of message.content) {
    lastBlockType = block.type;
    if (block.type === "text" && block.text.length > 0) {
      parts.push(block.text);
    } else if (block.type === "thinking") {
      if (block.redacted) {
        hasRedactedThinking = true;
      } else if (block.thinking.length > 0) {
        thinkingParts.push(block.thinking);
      }
    } else if (block.type === "toolCall") {
      toolCalls.push(block);
    }
  }

  const thinkingText = thinkingParts.join("\n\n").trim();
  const isThinkingActive = isStreaming && lastBlockType === "thinking";
  const reasoningTokens =
    typeof message.usage?.reasoning === "number" && message.usage.reasoning > 0
      ? message.usage.reasoning
      : undefined;
  const recordedLevel =
    message.thinkingLevel !== undefined && message.thinkingLevel !== "off"
      ? message.thinkingLevel
      : undefined;

  const thinking: ThinkingView | undefined =
    thinkingText.length > 0 ||
    hasRedactedThinking ||
    isThinkingActive ||
    reasoningTokens !== undefined
      ? {
          text: thinkingText,
          ...(hasRedactedThinking ? { redacted: true } : {}),
          ...(isThinkingActive ? { active: true } : {}),
          ...(reasoningTokens === undefined ? {} : { tokens: reasoningTokens }),
          ...(recordedLevel === undefined ? {} : { level: recordedLevel }),
        }
      : undefined;

  const text = parts.join("");
  if (message.errorMessage) {
    const formatted = formatErrorMessage(message.errorMessage);
    return {
      text: text.length > 0 ? `${text}\n\n[错误] ${formatted.summary}` : formatted.summary,
      ...(thinking === undefined ? {} : { thinking }),
      ...(formatted.detail === undefined ? {} : { errorDetail: formatted.detail }),
      toolCalls,
    };
  }
  if (text.length > 0) {
    return {
      text,
      ...(thinking === undefined ? {} : { thinking }),
      toolCalls,
    };
  }
  if (message.stopReason === "aborted" && toolCalls.length === 0) {
    return {
      text: "（已停止生成）",
      ...(thinking === undefined ? {} : { thinking }),
      toolCalls,
    };
  }
  return {
    text: "",
    ...(thinking === undefined ? {} : { thinking }),
    toolCalls,
  };
}

function isUserMessage(message: Message | undefined): message is UserMessage {
  return message?.role === "user";
}

function isAssistantMessage(message: Message | undefined): message is AssistantMessage {
  return message?.role === "assistant";
}

function isToolResultMessage(message: Message | undefined): message is ToolResultMessage {
  return message?.role === "toolResult";
}

function parseNestedArgs(preview: string): unknown {
  try {
    return JSON.parse(preview);
  } catch {
    // Historical codemode calls can contain a truncated JSON preview.
    return preview;
  }
}

function extractCodemodeDetailsCalls(details: unknown): readonly ToolCallView[] | undefined {
  if (typeof details !== "object" || details === null || !("calls" in details)) {
    return undefined;
  }
  const rawCalls = (details as { calls?: unknown }).calls;
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return undefined;

  const result: ToolCallView[] = [];
  for (const raw of rawCalls) {
    if (typeof raw !== "object" || raw === null) continue;
    const call = raw as Partial<CodemodeNestedCall>;
    if (typeof call.id !== "number" || typeof call.name !== "string") continue;
    const status: ToolCallStatus =
      call.status === "ok" ||
      call.status === "error" ||
      call.status === "cancelled" ||
      call.status === "running"
        ? call.status
        : "ok";
    result.push({
      callId: `c${call.id}`,
      name: call.name,
      ...(typeof call.subject === "object" && call.subject !== null && !Array.isArray(call.subject)
        ? { subject: call.subject }
        : {}),
      ...(typeof call.args === "string" && call.args.length > 0
        ? { args: parseNestedArgs(call.args) }
        : {}),
      status,
      ...(typeof call.durationMs === "number" ? { durationMs: call.durationMs } : {}),
      ...(typeof call.error === "string" && call.error.length > 0 ? { error: call.error } : {}),
    });
  }
  return result.length > 0 ? result : undefined;
}

function mapLiveNestedSlots(
  slots: readonly NestedToolSlot[] | undefined,
): readonly ToolCallView[] | undefined {
  if (!slots || slots.length === 0) return undefined;
  return slots.map((slot) => {
    const status: ToolCallStatus =
      slot.status === "done" ? (slot.summary?.isError ? "error" : "ok") : slot.status;
    return {
      callId: slot.callId.slice(slot.parentCallId.length + 1),
      name: slot.name,
      args: slot.arguments,
      ...(slot.output ? { output: slot.output } : {}),
      status,
      ...(slot.summary?.durationMs === undefined ? {} : { durationMs: slot.summary.durationMs }),
      ...(slot.summary?.error === undefined ? {} : { error: slot.summary.error }),
    };
  });
}

function buildToolCallView(
  call: ToolCall,
  result: ToolResultMessage | undefined,
  liveSlot: ToolSlot | undefined,
  liveNested: readonly NestedToolSlot[] | undefined,
): ToolCallView {
  const base = { callId: call.id, name: call.name, args: call.arguments };
  if (result !== undefined) {
    const { text: output, images } = extractToolResultContent(result.content, call.name);
    const nestedCalls = extractCodemodeDetailsCalls(result.details);
    return {
      ...base,
      status: result.isError ? "error" : "ok",
      ...(output.length > 0 ? { output } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(result.isError ? { isError: true } : {}),
      ...(nestedCalls === undefined ? {} : { nestedCalls }),
    };
  }

  if (liveSlot !== undefined) {
    const status: ToolCallStatus = liveSlot.status === "done" ? "ok" : liveSlot.status;
    const nestedCalls = mapLiveNestedSlots(liveNested);
    return {
      ...base,
      status,
      ...(liveSlot.output !== undefined && liveSlot.output.length > 0
        ? { output: liveSlot.output }
        : {}),
      ...(nestedCalls === undefined ? {} : { nestedCalls }),
    };
  }

  return {
    ...base,
    status: "pending",
  };
}

interface IndexedToolResult {
  readonly entryId: number;
  readonly message: ToolResultMessage;
}

const COMPACTION_SUMMARY_RE =
  /^The conversation history before this point was compacted into the following summary:\s*<summary>\s*([\s\S]*?)\s*<\/summary>\s*$/;

function extractCompactionPreview(summary: string): string | undefined {
  let headingFallback: string | undefined;
  for (const rawLine of summary.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    if (/^#{1,6}\s+/.test(trimmed)) {
      if (headingFallback === undefined) {
        const heading = trimmed.replace(/^#{1,6}\s+/, "").trim();
        if (heading.length > 0) headingFallback = heading;
      }
      continue;
    }
    const cleaned = trimmed
      .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/\*\*(.*?)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .trim();
    if (cleaned.length === 0 || cleaned === "(none)") continue;
    return cleaned.length > 88 ? `${cleaned.slice(0, 87)}…` : cleaned;
  }
  if (headingFallback !== undefined) {
    return headingFallback.length > 88 ? `${headingFallback.slice(0, 87)}…` : headingFallback;
  }
  return undefined;
}

function extractCompactionView(entry: EntryRecord): CompactionView | undefined {
  if (entry.kind !== "pi.compaction") {
    return undefined;
  }
  const firstModelMessage = entry.model?.[0];
  if (!isUserMessage(firstModelMessage)) {
    return undefined;
  }
  const { rawText } = extractUserContent(firstModelMessage.content);
  const trimmedRaw = rawText.trim();
  if (trimmedRaw.length === 0) return undefined;

  const match = COMPACTION_SUMMARY_RE.exec(trimmedRaw);
  const summary = (match?.[1] ?? trimmedRaw).trim();
  if (summary.length === 0) return undefined;

  let source: CompactionSource;
  let sourceLabel: string;
  const reason =
    typeof entry.data === "object" && entry.data !== null && !Array.isArray(entry.data)
      ? (entry.data as { readonly reason?: unknown }).reason
      : undefined;
  if (reason === "manual") {
    source = "manual";
    sourceLabel = "手动压缩";
  } else if (reason === "overflow") {
    source = "overflow";
    sourceLabel = "溢出压缩";
  } else {
    source = "threshold";
    sourceLabel = "自动压缩";
  }

  const preview = extractCompactionPreview(summary);
  return {
    source,
    sourceLabel,
    summary,
    ...(preview === undefined ? {} : { preview }),
  };
}

function formatAssistantSpeaker(provider?: string, model?: string): string {
  if (provider && model) return `${provider} / ${model}`;
  if (model) return model;
  return "Assistant";
}

function entryToChatMessage(
  entry: EntryRecord,
  toolResultsByCallId: ReadonlyMap<string, IndexedToolResult>,
  liveToolsByCallId: ReadonlyMap<string, ToolSlot>,
  liveNestedByParent: ReadonlyMap<string, readonly NestedToolSlot[]>,
  matchedToolResultIds: Set<string>,
): ChatMessageItem | null {
  const firstModelMessage = entry.model?.[0];

  if (entry.kind === "pi.user" && isUserMessage(firstModelMessage)) {
    const { rawText, images } = extractUserContent(firstModelMessage.content);
    const { speaker, text } = parseAttributedUserText(rawText);
    return {
      key: `entry-${entry.id}`,
      entryId: entry.id,
      turnEndEntryId: entry.id,
      sourceConversationId: entry.conversationId,
      canEditBranch: true,
      role: "user",
      speaker,
      text,
      ...(images.length > 0 ? { images } : {}),
      ...(typeof firstModelMessage.timestamp === "number"
        ? { timestamp: firstModelMessage.timestamp }
        : {}),
    };
  }

  if (entry.kind === "pi.assistant" && isAssistantMessage(firstModelMessage)) {
    const { text, thinking, errorDetail, toolCalls } = extractAssistantContent(
      firstModelMessage,
      false,
    );
    const isError =
      firstModelMessage.stopReason === "error" || Boolean(firstModelMessage.errorMessage);
    const speaker = formatAssistantSpeaker(firstModelMessage.provider, firstModelMessage.model);

    let turnEndEntryId: number = entry.id;
    let hasIncompleteTools = false;
    const toolCallViews = toolCalls.map((call) => {
      const indexed = toolResultsByCallId.get(call.id);
      if (indexed !== undefined) {
        matchedToolResultIds.add(call.id);
        if (indexed.entryId > turnEndEntryId) turnEndEntryId = indexed.entryId;
      }
      const view = buildToolCallView(
        call,
        indexed?.message,
        liveToolsByCallId.get(call.id),
        liveNestedByParent.get(call.id),
      );
      if (
        view.status === "pending" ||
        view.status === "running" ||
        view.status === "sleeping" ||
        view.status === "waiting"
      ) {
        hasIncompleteTools = true;
      }
      return view;
    });

    return {
      key: `entry-${entry.id}`,
      entryId: entry.id,
      turnEndEntryId,
      sourceConversationId: entry.conversationId,
      canForkAfter: !hasIncompleteTools,
      role: "assistant",
      speaker,
      text: text || (toolCallViews.length > 0 || thinking !== undefined ? "" : "（空回复）"),
      ...(thinking === undefined ? {} : { thinking }),
      ...(toolCallViews.length > 0 ? { toolCalls: toolCallViews } : {}),
      ...(errorDetail === undefined ? {} : { errorDetail }),
      ...(typeof firstModelMessage.timestamp === "number"
        ? { timestamp: firstModelMessage.timestamp }
        : {}),
      isError,
    };
  }

  if (entry.kind === SCHEDULE_TRIGGER_ENTRY_KIND && isUserMessage(firstModelMessage)) {
    const { rawText } = extractUserContent(firstModelMessage.content);
    const data = entry.data as Partial<ScheduleTriggerEntryData> | undefined;
    const scheduleName =
      typeof data?.scheduleName === "string" && data.scheduleName.trim().length > 0
        ? data.scheduleName.trim()
        : "定时任务";
    const runMeta =
      typeof data?.runSeq === "number" ? `定时唤醒 · 第 ${data.runSeq} 次` : "定时唤醒";
    const cleanedText = rawText.replace(/^\[Scheduled (?:Run|Trigger) #\d+[^\]]*\]\n+/, "").trim();
    return {
      key: `entry-${entry.id}`,
      entryId: entry.id,
      turnEndEntryId: entry.id,
      sourceConversationId: entry.conversationId,
      role: "user",
      speaker: scheduleName,
      meta: runMeta,
      text: cleanedText || rawText,
      ...(typeof firstModelMessage.timestamp === "number"
        ? { timestamp: firstModelMessage.timestamp }
        : typeof data?.at === "number"
          ? { timestamp: data.at }
          : {}),
    };
  }

  if (entry.kind === SCHEDULE_REPORT_ENTRY_KIND) {
    const data = entry.data as Partial<ScheduleReportEntryData> | undefined;
    const scheduleId = typeof data?.scheduleId === "string" ? data.scheduleId : "";
    const scheduleName =
      typeof data?.scheduleName === "string" && data.scheduleName.trim().length > 0
        ? data.scheduleName.trim()
        : "定时任务";
    const level: ScheduleReportLevel = data?.level === "error" ? "error" : "info";
    const message =
      typeof data?.message === "string" && data.message.trim().length > 0
        ? data.message.trim()
        : isUserMessage(firstModelMessage)
          ? extractUserContent(firstModelMessage.content).rawText.trim()
          : "";
    const timestamp =
      typeof data?.at === "number"
        ? data.at
        : isUserMessage(firstModelMessage) && typeof firstModelMessage.timestamp === "number"
          ? firstModelMessage.timestamp
          : undefined;
    const runSeq =
      typeof data?.runSeq === "number" && Number.isSafeInteger(data.runSeq)
        ? data.runSeq
        : undefined;
    const metaParts = ["定时通知"];
    if (runSeq !== undefined) {
      metaParts.push(`第 ${runSeq} 次`);
    }
    return {
      key: `entry-${entry.id}`,
      entryId: entry.id,
      turnEndEntryId: entry.id,
      sourceConversationId: entry.conversationId,
      role: "system",
      speaker: scheduleName,
      meta: metaParts.join(" · "),
      text: message,
      isError: level === "error",
      scheduleReport: {
        scheduleId,
        scheduleName,
        level,
        message,
        ...(runSeq === undefined ? {} : { runSeq }),
      },
      ...(timestamp === undefined ? {} : { timestamp }),
    };
  }

  if (entry.kind === USER_BASH_ENTRY_KIND) {
    const data = entry.data as Partial<UserBashEntryData> | undefined;
    const item = userBashDataToChatMessage(`entry-${entry.id}`, data, {
      entryId: entry.id,
      sourceConversationId: entry.conversationId,
    });
    if (item !== null) return item;
  }

  const compaction = extractCompactionView(entry);
  if (compaction !== undefined) {
    const timestamp =
      isUserMessage(firstModelMessage) && typeof firstModelMessage.timestamp === "number"
        ? firstModelMessage.timestamp
        : undefined;
    return {
      key: `entry-${entry.id}`,
      entryId: entry.id,
      turnEndEntryId: entry.id,
      sourceConversationId: entry.conversationId,
      role: "system",
      speaker: "上下文压缩",
      text: "",
      compaction,
      ...(timestamp === undefined ? {} : { timestamp }),
    };
  }

  return null;
}

export function getLiveState(view: ConversationView | null): LiveState | undefined {
  return view?.docs["pi.live"] as LiveState | undefined;
}

export function getAgentState(view: ConversationView | null): AgentState | undefined {
  return view?.docs["pi.agent"] as AgentState | undefined;
}

export function getInboxState(view: ConversationView | null): InboxState | undefined {
  return view?.docs["pi.inbox"] as InboxState | undefined;
}

export function getUsageState(view: ConversationView | null): UsageState | undefined {
  return view?.docs["pi.usage"] as UsageState | undefined;
}

export function calculateContextTokens(usage: Usage | undefined): number {
  if (usage === undefined) return 0;
  return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function splitModelUsageKey(key: string): { readonly provider: string; readonly modelId: string } {
  const slash = key.indexOf("/");
  if (slash <= 0) return { provider: "", modelId: key };
  return {
    provider: key.slice(0, slash),
    modelId: key.slice(slash + 1),
  };
}

export function deriveConversationUsage(view: ConversationView | null): ConversationUsageSummary {
  const usageState = getUsageState(view);
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let reasoning = 0;
  let totalTokens = 0;
  let costTotal = 0;
  let hasProviderCost = false;
  let costEntryCount = 0;
  let providerCostEntryCount = 0;
  const models: ModelUsageRow[] = [];

  if (usageState !== undefined) {
    for (const [key, usage] of Object.entries(usageState.models ?? {})) {
      if (usage === undefined) continue;
      const rowInput = usage.input ?? 0;
      const rowOutput = usage.output ?? 0;
      const rowCacheRead = usage.cacheRead ?? 0;
      const rowCacheWrite = usage.cacheWrite ?? 0;
      const rowReasoning = typeof usage.reasoning === "number" ? usage.reasoning : 0;
      const rowTotal = usage.totalTokens || rowInput + rowOutput + rowCacheRead + rowCacheWrite;
      const rowCost = usage.cost?.total ?? 0;
      const rowFromProvider = usage.cost?.totalFromProvider === true;

      if (rowTotal === 0 && rowCost === 0) continue;

      input += rowInput;
      output += rowOutput;
      cacheRead += rowCacheRead;
      cacheWrite += rowCacheWrite;
      reasoning += rowReasoning;
      totalTokens += rowTotal;
      costTotal += rowCost;
      if (rowCost > 0) {
        costEntryCount += 1;
        if (rowFromProvider) {
          hasProviderCost = true;
          providerCostEntryCount += 1;
        }
      }

      const { provider, modelId } = splitModelUsageKey(key);
      models.push({
        key,
        provider,
        modelId,
        input: rowInput,
        output: rowOutput,
        cacheRead: rowCacheRead,
        cacheWrite: rowCacheWrite,
        reasoning: rowReasoning,
        totalTokens: rowTotal,
        costTotal: rowCost,
        hasProviderCost: rowFromProvider,
        allProviderCost: rowFromProvider,
      });
    }

    for (const usage of Object.values(usageState.tools ?? {})) {
      if (usage === undefined) continue;
      const toolInput = usage.input ?? 0;
      const toolOutput = usage.output ?? 0;
      const toolCacheRead = usage.cacheRead ?? 0;
      const toolCacheWrite = usage.cacheWrite ?? 0;
      const toolReasoning = typeof usage.reasoning === "number" ? usage.reasoning : 0;
      const toolTotal =
        usage.totalTokens || toolInput + toolOutput + toolCacheRead + toolCacheWrite;
      const toolCost = usage.cost?.total ?? 0;
      const toolFromProvider = usage.cost?.totalFromProvider === true;

      input += toolInput;
      output += toolOutput;
      cacheRead += toolCacheRead;
      cacheWrite += toolCacheWrite;
      reasoning += toolReasoning;
      totalTokens += toolTotal;
      costTotal += toolCost;
      if (toolCost > 0) {
        costEntryCount += 1;
        if (toolFromProvider) {
          hasProviderCost = true;
          providerCostEntryCount += 1;
        }
      }
    }
  }

  models.sort((a, b) => b.totalTokens - a.totalTokens);

  const totalInput = input + cacheRead + cacheWrite;
  const cacheHitRate = cacheRead > 0 && totalInput > 0 ? cacheRead / totalInput : undefined;
  const allProviderCost = costEntryCount > 0 && providerCostEntryCount === costEntryCount;

  return {
    totals: {
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoning,
      totalTokens,
      costTotal,
      hasProviderCost,
      allProviderCost,
    },
    models,
    hasUsage: totalTokens > 0 || costTotal > 0,
    ...(cacheHitRate === undefined ? {} : { cacheHitRate }),
  };
}

export function deriveContextUsage(
  state: SessionSnapshotState,
  contextWindow?: number,
): ContextUsageInfo {
  const view = state.view;
  const live = getLiveState(view);
  const compacting = (live?.compactions?.length ?? 0) > 0;
  const rawFailure = live?.compactionFailure?.error;
  const compactionFailure =
    typeof rawFailure === "string" && rawFailure.trim().length > 0
      ? formatErrorMessage(rawFailure).summary
      : undefined;
  const validWindow =
    typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : undefined;

  if (view === null) {
    return {
      tokens: 0,
      ...(validWindow === undefined ? {} : { contextWindow: validWindow }),
      compacted: false,
      compacting,
      ...(compactionFailure === undefined ? {} : { compactionFailure }),
    };
  }

  const merged = new Map<number, EntryRecord>();
  for (const entry of state.olderEntries) {
    merged.set(entry.id, entry);
  }
  for (const entry of view.entries) {
    merged.set(entry.id, entry);
  }
  const ordered = [...merged.values()].toSorted((a, b) => a.id - b.id);

  let tokens = 0;
  let compacted = false;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const entry = ordered[i];
    if (entry === undefined) continue;
    if (entry.kind === "pi.compaction") {
      compacted = true;
      break;
    }
    if (entry.kind === "pi.reset") {
      if (extractCompactionView(entry) !== undefined) {
        compacted = true;
      }
      break;
    }
    if (tokens === 0 && entry.kind === "pi.assistant") {
      const first = entry.model?.[0];
      if (
        isAssistantMessage(first) &&
        first.stopReason !== "error" &&
        first.stopReason !== "aborted"
      ) {
        const measured = calculateContextTokens(first.usage);
        if (measured > 0) {
          tokens = measured;
        }
      }
    }
  }

  const ratio = tokens > 0 && validWindow !== undefined ? tokens / validWindow : undefined;

  return {
    tokens,
    ...(validWindow === undefined ? {} : { contextWindow: validWindow }),
    ...(ratio === undefined ? {} : { ratio }),
    compacted,
    compacting,
    ...(compactionFailure === undefined ? {} : { compactionFailure }),
  };
}

export function getConversationModel(view: ConversationView | null): ModelRef | undefined {
  return getAgentState(view)?.model;
}

export function getConversationThinkingLevel(view: ConversationView | null): ModelThinkingLevel {
  return getAgentState(view)?.thinkingLevel ?? "off";
}

export function isConversationBusy(view: ConversationView | null): boolean {
  return getLiveState(view)?.run !== undefined;
}

export function deriveChatMessages(state: SessionSnapshotState): readonly ChatMessageItem[] {
  const view = state.view;
  if (view === null) return [];

  const merged = new Map<number, EntryRecord>();
  for (const entry of state.olderEntries) {
    merged.set(entry.id, entry);
  }
  for (const entry of view.entries) {
    merged.set(entry.id, entry);
  }

  const orderedEntries = [...merged.values()].toSorted((a, b) => a.id - b.id);

  const toolResultsByCallId = new Map<string, IndexedToolResult>();
  for (const entry of orderedEntries) {
    const first = entry.model?.[0];
    if (entry.kind === "pi.tool-result" && isToolResultMessage(first)) {
      toolResultsByCallId.set(first.toolCallId, { entryId: entry.id, message: first });
    }
  }

  const live = getLiveState(view);
  const liveToolsByCallId = new Map<string, ToolSlot>();
  if (live?.tools) {
    for (const slot of live.tools) {
      liveToolsByCallId.set(slot.callId, slot);
    }
  }

  const liveNestedByParent = new Map<string, NestedToolSlot[]>();
  if (live?.nestedTools) {
    for (const nested of live.nestedTools) {
      const existing = liveNestedByParent.get(nested.parentCallId);
      if (existing) existing.push(nested);
      else liveNestedByParent.set(nested.parentCallId, [nested]);
    }
  }

  const matchedToolResultIds = new Set<string>();
  const items: ChatMessageItem[] = [];

  for (const entry of orderedEntries) {
    const item = entryToChatMessage(
      entry,
      toolResultsByCallId,
      liveToolsByCallId,
      liveNestedByParent,
      matchedToolResultIds,
    );
    if (item !== null) {
      items.push(item);
      continue;
    }

    // Fallback for orphaned tool-result entries whose assistant entry fell outside the loaded window.
    const first = entry.model?.[0];
    if (
      entry.kind === "pi.tool-result" &&
      isToolResultMessage(first) &&
      !matchedToolResultIds.has(first.toolCallId)
    ) {
      const { text: output, images } = extractToolResultContent(first.content, first.toolName);
      const nestedCalls = extractCodemodeDetailsCalls(first.details);
      items.push({
        key: `entry-${entry.id}`,
        entryId: entry.id,
        turnEndEntryId: entry.id,
        sourceConversationId: entry.conversationId,
        role: "assistant",
        speaker: "Assistant",
        text: "",
        toolCalls: [
          {
            callId: first.toolCallId,
            name: first.toolName,
            status: first.isError ? "error" : "ok",
            ...(output.length > 0 ? { output } : {}),
            ...(images.length > 0 ? { images } : {}),
            ...(first.isError ? { isError: true } : {}),
            ...(nestedCalls === undefined ? {} : { nestedCalls }),
          },
        ],
        ...(typeof first.timestamp === "number" ? { timestamp: first.timestamp } : {}),
      });
    }
  }

  // Enrich committed messages with inline branch switchers and fork inheritance boundaries.
  const activeId = state.activeConversationId;
  if (activeId !== null && state.conversations.length > 0) {
    const convById = new Map<number, ConversationSummary>();
    for (const conv of state.conversations) convById.set(conv.id, conv);
    const activeConv = convById.get(activeId);

    if (activeConv !== undefined) {
      // Map each fork point on the active ancestor path -> the branch ID chosen on the active path.
      const activeChoiceAtFork = new Map<string, number>();
      let walk: ConversationSummary | undefined = activeConv;
      const visited = new Set<number>();
      while (walk !== undefined && !visited.has(walk.id)) {
        visited.add(walk.id);
        if (walk.standalone || walk.parent === undefined) break;
        activeChoiceAtFork.set(`${walk.parent.conversationId}:${walk.parent.at}`, walk.id);
        walk = convById.get(walk.parent.conversationId);
      }

      // Group in-tree child forks by parent conversation ID.
      const forksByParentConv = new Map<number, Map<number, ConversationSummary[]>>();
      for (const conv of state.conversations) {
        if (conv.standalone || conv.parent === undefined || conv.rootId !== activeConv.rootId) {
          continue;
        }
        let byEntry = forksByParentConv.get(conv.parent.conversationId);
        if (!byEntry) {
          byEntry = new Map<number, ConversationSummary[]>();
          forksByParentConv.set(conv.parent.conversationId, byEntry);
        }
        const list = byEntry.get(conv.parent.at);
        if (list) list.push(conv);
        else byEntry.set(conv.parent.at, [conv]);
      }

      const activeParentConv =
        activeConv.parent === undefined
          ? undefined
          : convById.get(activeConv.parent.conversationId);
      const activeParentLabel =
        activeParentConv !== undefined
          ? formatConversationLabel(convById.get(activeParentConv.rootId) ?? activeParentConv)
          : activeConv.parent !== undefined
            ? `对话 #${activeConv.parent.conversationId}`
            : undefined;
      let sawInherited = false;
      let markedBoundary = false;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item === undefined || item.entryId === undefined) continue;
        const startId = item.entryId;
        const endId = item.turnEndEntryId ?? startId;
        const ownerId = item.sourceConversationId;

        let branchGroup: InlineBranchGroup | undefined;
        if (ownerId !== undefined) {
          const byEntry = forksByParentConv.get(ownerId);
          if (byEntry !== undefined) {
            for (const [atEntryId, children] of byEntry) {
              if (atEntryId >= startId && atEntryId <= endId && children.length > 0) {
                const parentConv = convById.get(ownerId);
                const sortedChildren = children.toSorted((a, b) => a.id - b.id);
                const branches =
                  parentConv !== undefined ? [parentConv, ...sortedChildren] : sortedChildren;
                const chosenId = activeChoiceAtFork.get(`${ownerId}:${atEntryId}`) ?? ownerId;
                const activeIndex = Math.max(
                  0,
                  branches.findIndex((b) => b.id === chosenId),
                );
                branchGroup = {
                  forkAtEntryId: atEntryId,
                  parentConversationId: ownerId,
                  branches,
                  activeIndex,
                };
                break;
              }
            }
          }
        }

        let forkBoundary: ForkBoundaryInfo | undefined;
        if (ownerId !== undefined && ownerId !== activeId) {
          sawInherited = true;
        } else if (
          !markedBoundary &&
          sawInherited &&
          ownerId === activeId &&
          activeConv.parent !== undefined &&
          activeParentLabel !== undefined
        ) {
          markedBoundary = true;
          forkBoundary = {
            fromConversationId: activeConv.parent.conversationId,
            fromLabel: activeParentLabel,
          };
        }

        if (branchGroup !== undefined || forkBoundary !== undefined) {
          items[i] = {
            ...item,
            ...(branchGroup === undefined ? {} : { branchGroup }),
            ...(forkBoundary === undefined ? {} : { forkBoundary }),
          };
        }
      }
    }
  }

  const partial = live?.generation?.message as AssistantMessage | undefined;
  const hasRunningTools = (live?.tools?.length ?? 0) > 0;
  // The answer is already in the entry list while yield or afterRun tasks finish.
  // Keeping the streaming row below it would move the browser's scroll anchor.
  if (
    live?.run !== undefined &&
    live.run.yield === undefined &&
    live.run.afterRun === undefined &&
    (live.generation !== undefined || !hasRunningTools)
  ) {
    const extracted = partial ? extractAssistantContent(partial, true) : undefined;
    const partialText = extracted?.text ?? "";
    const partialThinking = extracted?.thinking;
    const partialToolCalls = extracted?.toolCalls.map((call) =>
      buildToolCallView(call, undefined, liveToolsByCallId.get(call.id), undefined),
    );
    const hasVisibleLiveContent =
      partialText.length > 0 ||
      partialThinking !== undefined ||
      (partialToolCalls !== undefined && partialToolCalls.length > 0);
    const activeModel = getConversationModel(view);
    const speaker = formatAssistantSpeaker(
      partial?.provider ?? activeModel?.provider,
      partial?.model ?? activeModel?.modelId,
    );
    items.push({
      key: `live-stream-${live.run.taskId}`,
      role: "assistant",
      speaker,
      text: hasVisibleLiveContent
        ? partialText
        : live.generation?.retry
          ? "正在重试模型请求…"
          : "正在思考…",
      ...(partialThinking === undefined ? {} : { thinking: partialThinking }),
      ...(partialToolCalls && partialToolCalls.length > 0 ? { toolCalls: partialToolCalls } : {}),
      streaming: true,
    });
  }

  const seenBashRequestIds = new Set<string>();
  for (const item of items) {
    if (item.userBashRequestId) {
      seenBashRequestIds.add(item.userBashRequestId);
    }
  }

  const inbox = getInboxState(view);
  if (inbox?.items) {
    for (const queued of inbox.items) {
      if (queued.mode === "write") {
        const entryObj = queued.entry as
          | { readonly kind?: unknown; readonly data?: unknown }
          | undefined;
        if (entryObj?.kind === USER_BASH_ENTRY_KIND) {
          const data = entryObj.data as Partial<UserBashEntryData> | undefined;
          const bashItem = userBashDataToChatMessage(`inbox-${queued.id}`, data);
          if (bashItem !== null) {
            if (bashItem.userBashRequestId) {
              seenBashRequestIds.add(bashItem.userBashRequestId);
            }
            items.push(bashItem);
          }
        }
        continue;
      }
      const { rawText, images } = extractUserContent(queued.content as UserMessage["content"]);
      const { speaker, text } = parseAttributedUserText(rawText);
      items.push({
        key: `inbox-${queued.id}`,
        role: "user",
        speaker,
        text,
        ...(images.length > 0 ? { images } : {}),
        queueMode: queued.mode,
      });
    }
  }

  if (state.activeBash !== null && !seenBashRequestIds.has(state.activeBash.requestId)) {
    const active = state.activeBash;
    const truncated = (active.droppedLines ?? 0) > 0 || (active.droppedBytes ?? 0) > 0;
    const output = formatUserBashOutput(active.output, truncated, undefined);
    items.push({
      key: `live-bash-${active.requestId}`,
      role: "user",
      speaker: active.username,
      text: "",
      timestamp: active.startedAt,
      userBashRequestId: active.requestId,
      toolCalls: [
        {
          callId: `user-bash-${active.requestId}`,
          name: "bash",
          status: "running",
          args: { command: active.command },
          ...(output.length > 0 ? { output } : {}),
        },
      ],
    });
  }

  return items;
}

function formatUserBashOutput(
  output: string,
  truncated: boolean,
  fullOutputPath: string | undefined,
): string {
  if (!truncated) return output;
  const note = fullOutputPath ? `[Full output: ${fullOutputPath}]` : "[Output truncated]";
  return output.length > 0 ? `${output.replace(/\n+$/, "")}\n\n${note}` : note;
}

function userBashDataToChatMessage(
  key: string,
  data: Partial<UserBashEntryData> | undefined,
  options?: {
    readonly entryId?: number;
    readonly sourceConversationId?: number;
  },
): ChatMessageItem | null {
  if (!data || typeof data.command !== "string") return null;
  const username =
    typeof data.username === "string" && data.username.trim().length > 0
      ? data.username.trim()
      : "用户";
  const exitCode = typeof data.exitCode === "number" ? data.exitCode : undefined;
  const cancelled = data.cancelled === true;
  const error = typeof data.error === "string" && data.error.length > 0 ? data.error : undefined;
  const isError = error !== undefined || (exitCode !== undefined && exitCode !== 0);
  const durationMs = typeof data.durationMs === "number" ? data.durationMs : undefined;
  const status: ToolCallStatus = cancelled ? "cancelled" : isError ? "error" : "ok";
  const output = formatUserBashOutput(
    typeof data.output === "string" ? data.output : "",
    data.truncated === true,
    typeof data.fullOutputPath === "string" ? data.fullOutputPath : undefined,
  );
  const errorDetail =
    error ??
    (exitCode !== undefined && exitCode !== 0 ? `Command exited with code ${exitCode}` : undefined);

  return {
    key,
    ...(options?.entryId === undefined
      ? {}
      : { entryId: options.entryId, turnEndEntryId: options.entryId }),
    ...(options?.sourceConversationId === undefined
      ? {}
      : { sourceConversationId: options.sourceConversationId }),
    role: "user",
    speaker: username,
    text: "",
    ...(typeof data.at === "number" ? { timestamp: data.at } : {}),
    ...(typeof data.requestId === "string" ? { userBashRequestId: data.requestId } : {}),
    toolCalls: [
      {
        callId: `user-bash-${data.requestId ?? key}`,
        name: "bash",
        status,
        args: { command: data.command },
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(output.length > 0 ? { output } : {}),
        ...(errorDetail === undefined ? {} : { error: errorDetail }),
        ...(isError ? { isError: true } : {}),
      },
    ],
  };
}

export function mergeEntryLists(
  a: readonly EntryRecord[],
  b: readonly EntryRecord[],
): readonly EntryRecord[] {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const merged = new Map<number, EntryRecord>();
  for (const item of a) merged.set(item.id, item);
  for (const item of b) merged.set(item.id, item);
  return [...merged.values()].toSorted((x, y) => x.id - y.id);
}

export function computeNewestEntryId(
  view: ConversationView | null,
  olderEntries: readonly EntryRecord[],
): number | null {
  const fromView = view?.entries.at(-1)?.id;
  if (fromView !== undefined) return fromView;
  if (view?.before !== undefined) return view.before;
  const fromOlder = olderEntries.at(-1)?.id;
  return fromOlder ?? null;
}

export function applyServerEvent(
  state: SessionSnapshotState,
  event: ServerEvent,
  cachedConversation?: CachedConversationEntries,
): SessionSnapshotState {
  switch (event.type) {
    case "session.snapshot":
      return {
        ...state,
        conversations: event.conversations,
        envGrants: event.envGrants,
        defaultEnvGrantId: event.defaultEnvGrantId,
        defaultThinkingLevel: event.defaultThinkingLevel,
      };

    case "conversation.view": {
      const sameConversation = state.activeConversationId === event.conversationId;
      let baselineEntries: readonly EntryRecord[] = [];
      let baselineHasOlder = false;
      if (sameConversation && state.view !== null) {
        baselineEntries = mergeEntryLists(state.olderEntries, state.view.entries);
        baselineHasOlder = state.hasOlder;
      } else if (cachedConversation !== undefined) {
        baselineEntries = cachedConversation.entries;
        baselineHasOlder = cachedConversation.hasOlder;
      }

      const baselineNewestId = baselineEntries.at(-1)?.id ?? null;
      const canMergeBaseline =
        baselineEntries.length > 0 &&
        baselineNewestId !== null &&
        (event.view.before === undefined || event.view.before <= baselineNewestId);

      let olderEntries: readonly EntryRecord[];
      let hasOlder: boolean;
      if (canMergeBaseline) {
        const firstViewEntryId = event.view.entries[0]?.id;
        olderEntries =
          firstViewEntryId === undefined
            ? baselineEntries
            : baselineEntries.filter((entry) => entry.id < firstViewEntryId);
        hasOlder = olderEntries.length === 0 ? event.view.before !== undefined : baselineHasOlder;
      } else {
        olderEntries = [];
        hasOlder = event.view.before !== undefined;
      }

      const firstEntryId = olderEntries[0]?.id ?? event.view.entries[0]?.id ?? null;
      const activeSummary = state.conversations.find((item) => item.id === event.conversationId);
      const keepTree =
        state.tree !== null &&
        activeSummary !== undefined &&
        state.tree.rootId === activeSummary.rootId;
      return {
        ...state,
        activeConversationId: event.conversationId,
        pendingConversationId: null,
        view: event.view,
        olderEntries,
        oldestLoadedId: firstEntryId,
        hasOlder,
        loadingOlder: false,
        tree: keepTree ? state.tree : null,
        activeBash: sameConversation ? state.activeBash : null,
        error: null,
      };
    }

    case "conversation.ops": {
      if (state.activeConversationId !== event.conversationId || state.view === null) {
        return state;
      }
      const prevView = state.view;
      const nextView = applyImmutable<ConversationView>(prevView, event.ops as readonly Op[]);

      let olderEntries = state.olderEntries;
      let oldestLoadedId = state.oldestLoadedId;
      let hasOlder = state.hasOlder;

      if (nextView.before !== prevView.before && nextView.before !== undefined) {
        const prevNewestId = computeNewestEntryId(prevView, state.olderEntries);
        if (prevNewestId !== null && nextView.before > prevNewestId) {
          // Overflow root replacement introduced a gap: reset olderEntries to avoid silent holes.
          olderEntries = [];
          oldestLoadedId = nextView.entries[0]?.id ?? null;
          hasOlder = true;
        } else if (prevView.entries.length > 0) {
          const nextFirstId = nextView.entries[0]?.id;
          const evicted = prevView.entries.filter(
            (entry) => nextFirstId === undefined || entry.id < nextFirstId,
          );
          if (evicted.length > 0) {
            olderEntries = mergeEntryLists(olderEntries, evicted);
            oldestLoadedId = olderEntries[0]?.id ?? oldestLoadedId;
          }
        }
      }

      if (oldestLoadedId === null) {
        oldestLoadedId = olderEntries[0]?.id ?? nextView.entries[0]?.id ?? null;
      }

      return {
        ...state,
        view: nextView,
        olderEntries,
        oldestLoadedId,
        hasOlder,
      };
    }

    case "conversation.deleted": {
      const clearActive = state.activeConversationId === event.conversationId;
      const clearPending = state.pendingConversationId === event.conversationId;
      if (!clearActive && !clearPending) {
        return state;
      }
      return {
        ...state,
        ...(clearPending ? { pendingConversationId: null } : {}),
        ...(clearActive
          ? {
              activeConversationId: null,
              view: null,
              olderEntries: [],
              oldestLoadedId: null,
              hasOlder: false,
              loadingOlder: false,
              tree: null,
              treeLoading: false,
              activeBash: null,
              error: null,
            }
          : {}),
      };
    }

    case "bash.status": {
      if (state.activeConversationId !== event.conversationId) {
        return state;
      }
      return {
        ...state,
        activeBash: event.active,
      };
    }

    case "command.result": {
      if (!event.ok) {
        return {
          ...state,
          loadingOlder: false,
          treeLoading: false,
          error: event.error.message,
        };
      }
      if (
        event.command === "conversation.entries" &&
        event.conversationId === state.activeConversationId &&
        event.page !== undefined
      ) {
        const merged = new Map<number, EntryRecord>();
        for (const item of event.page.items) merged.set(item.id, item);
        for (const item of state.olderEntries) merged.set(item.id, item);
        const ordered = [...merged.values()].toSorted((a, b) => a.id - b.id);
        const nextOldestLoadedId = ordered[0]?.id ?? state.oldestLoadedId;
        const madeProgress =
          event.page.items.length > 0 &&
          (state.oldestLoadedId === null ||
            (nextOldestLoadedId !== null && nextOldestLoadedId < state.oldestLoadedId));
        return {
          ...state,
          olderEntries: ordered,
          oldestLoadedId: nextOldestLoadedId,
          hasOlder: event.page.next !== undefined && madeProgress,
          loadingOlder: false,
          error: null,
        };
      }
      if (event.command === "conversation.tree" && event.tree !== undefined) {
        return {
          ...state,
          tree: event.tree,
          treeLoading: false,
          error: null,
        };
      }
      return { ...state, error: null };
    }

    case "error":
      return {
        ...state,
        error: event.error.message,
      };
  }
}
