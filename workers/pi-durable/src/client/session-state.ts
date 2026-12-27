import type {
  AssistantMessage,
  ModelThinkingLevel,
  ToolCall,
  ToolResultMessage,
  Usage,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionEntry,
  ResetEntry,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import type {
  AgentState,
  ConversationView,
  EntryRecord,
  TranscriptItem,
  InboxState,
  LiveState,
  ModelRef,
  NestedToolSlot,
  ToolSlot,
  UsageState,
} from "@earendil-works/pi-durable";
import type { CodemodeNestedCall } from "@earendil-works/pi-durable/codemode";

import {
  compactionSummary,
  isPromptEntry,
  ScheduleReportEntry,
  EnvironmentEntry,
  environmentChange,
  scheduleReport,
  ScheduleTriggerEntry,
  scheduleTrigger,
  UserBashEntry,
  userMessage,
} from "@/shared/entries.ts";
import {
  BUILTIN_SANDBOX_ENV_ID,
  isSupportedPromptImageMimeType,
  type AttachmentRef,
  type ActiveUserBashState,
  type ConversationSummary,
  type ConversationTreeSnapshot,
  type MediaImageRef,
  type ProjectEnvGrantSummary,
  type ScheduleTriggerEntryData,
  type PromptImageMimeType,
  type PromptWhenBusy,
  type ThinkingLevel,
  type UserBashEntryData,
} from "@/shared/protocol.ts";

import { formatErrorMessage } from "./error-format.ts";

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "closed";

export type ToolCallStatus =
  | "pending"
  | "running"
  | "sleeping"
  | "waiting"
  | "ok"
  | "error"
  | "cancelled";

export function isToolCallActive(status: ToolCallStatus): boolean {
  return (
    status === "pending" || status === "running" || status === "sleeping" || status === "waiting"
  );
}

export interface ToolCallView {
  readonly callId: string;
  readonly name: string;
  readonly status: ToolCallStatus;
  readonly args?: unknown;
  readonly details?: ToolResultMessage["details"];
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
  readonly mediaRef: MediaImageRef;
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

export interface CompactionView {
  readonly sourceLabel: string;
  readonly summary: string;
  readonly preview?: string;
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
  readonly attachments?: readonly AttachmentRef[];
  readonly files?: readonly AttachmentRef[];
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
  readonly scheduleReport?: true;
  readonly userBashRequestId?: string;
  readonly toolCalls?: readonly ToolCallView[];
  readonly errorDetail?: string;
  readonly timestamp?: number;
  readonly streaming?: boolean;
  readonly gap?: Extract<TranscriptItem, { kind: "gap" }>;
  readonly queuedInput?: { authorId: string; submissionId: number };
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
  readonly items: readonly TranscriptItem[];
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly tree: ConversationTreeSnapshot | null;
  readonly treeLoading: boolean;
  readonly compactPending: boolean;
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
    items: [],
    hasOlder: false,
    loadingOlder: false,
    tree: null,
    treeLoading: false,
    compactPending: false,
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
      parentLabel,
    });
  }

  return items.toSorted((a, b) => b.latestBranchId - a.latestBranchId);
}

function isValidMediaImageRef(value: unknown): value is MediaImageRef {
  if (typeof value !== "object" || value === null) return false;
  const ref = value as Record<string, unknown>;
  // The server signs with a 16-byte token encoded as lowercase hex.
  if (typeof ref.token !== "string" || !/^[0-9a-f]{32}$/.test(ref.token)) return false;
  if (typeof ref.index !== "number" || !Number.isSafeInteger(ref.index) || ref.index < 0)
    return false;
  const validId = (id: unknown) => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
  return ref.kind === "entry"
    ? validId(ref.entryId)
    : ref.kind === "inbox" && validId(ref.conversationId) && validId(ref.submissionId);
}

const CODEMODE_OUTPUT_HEADER_RE = /^Script (?:completed|failed)\nWall time [^\n]+\nOutput:\n$/;
const CODEMODE_NO_ENV_IMAGE_SAVE_RE =
  /^\[Image \([^)\n]+\) could not be saved: no execution environment\]$/;

function extractImageBlock({
  mimeType,
  mediaRef,
}: {
  readonly mimeType: string;
  readonly mediaRef?: unknown;
}): ChatMessageImage | null {
  return isSupportedPromptImageMimeType(mimeType) && isValidMediaImageRef(mediaRef)
    ? { mimeType, mediaRef }
    : null;
}

function userMessageMedia({
  attachments,
  images: blocks,
  imageAttachmentIndices,
}: ReturnType<typeof userMessage>) {
  const images: ChatMessageImage[] = [];
  const previewed = new Set<number>();
  for (const [i, block] of blocks.entries()) {
    const image = extractImageBlock(block);
    if (!image) continue;
    images.push(image);
    // Older entries have no mapping. Only infer it when every attachment has an image.
    const index =
      imageAttachmentIndices?.[i] ?? (blocks.length === attachments?.length ? i : undefined);
    if (index !== undefined) previewed.add(index);
  }
  return {
    attachments,
    files: previewed.size ? attachments?.filter((_, i) => !previewed.has(i)) : attachments,
    images: images.length ? images : undefined,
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
    } else if (!isCodemode) {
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
          redacted: hasRedactedThinking || undefined,
          active: isThinkingActive || undefined,
          tokens: reasoningTokens,
          level: recordedLevel,
        }
      : undefined;

  const text = parts.join("");
  if (message.errorMessage) {
    const formatted = formatErrorMessage(message.errorMessage);
    return {
      text: text.length > 0 ? `${text}\n\n[错误] ${formatted.summary}` : formatted.summary,
      thinking,
      errorDetail: formatted.detail,
      toolCalls,
    };
  }
  const stopped = message.stopReason === "aborted" && toolCalls.length === 0;
  return { text: text || (stopped ? "（已停止生成）" : ""), thinking, toolCalls };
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
      subject:
        typeof call.subject === "object" && call.subject !== null && !Array.isArray(call.subject)
          ? call.subject
          : undefined,
      args:
        typeof call.args === "string" && call.args.length > 0
          ? parseNestedArgs(call.args)
          : undefined,
      status,
      durationMs: typeof call.durationMs === "number" ? call.durationMs : undefined,
      error: typeof call.error === "string" && call.error.length > 0 ? call.error : undefined,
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
      details: slot.details,
      output: slot.output || undefined,
      status,
      durationMs: slot.summary?.durationMs,
      error: slot.summary?.error,
    };
  });
}

function buildToolCallView(
  call: ToolCall,
  result: ToolResultMessage | undefined,
  liveSlot: ToolSlot | undefined,
  liveNested: readonly NestedToolSlot[] | undefined,
  fallbackStatus: "pending" | "cancelled" = "pending",
): ToolCallView {
  const base = { callId: call.id, name: call.name, args: call.arguments };
  if (result !== undefined) {
    const { text: output, images } = extractToolResultContent(result.content, call.name);
    const nestedCalls = extractCodemodeDetailsCalls(result.details);
    return {
      ...base,
      status: result.isError ? "error" : "ok",
      details: result.details,
      output: output || undefined,
      images: images.length > 0 ? images : undefined,
      isError: result.isError || undefined,
      nestedCalls,
    };
  }

  return withProgress({ ...base, status: fallbackStatus }, liveSlot, liveNested);
}

function withProgress(
  call: ToolCallView,
  slot?: ToolSlot,
  nested?: readonly NestedToolSlot[],
): ToolCallView {
  if (!slot || !isToolCallActive(call.status)) return call;
  return {
    ...call,
    status: slot.status === "done" ? "ok" : slot.status,
    details: slot.details,
    output: slot.output || undefined,
    nestedCalls: mapLiveNestedSlots(nested),
  };
}

interface IndexedToolResult {
  readonly entryId: number;
  readonly message: ToolResultMessage;
}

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
  const summary = compactionSummary(entry);
  if (!summary) return;
  const reason = CompactionEntry.is(entry) ? entry.data?.reason : undefined;
  const sourceLabel =
    reason === "manual" ? "手动压缩" : reason === "overflow" ? "溢出压缩" : "自动压缩";
  return { sourceLabel, summary, preview: extractCompactionPreview(summary) };
}

function formatAssistantSpeaker(provider?: string, model?: string): string {
  if (provider && model) return `${provider} / ${model}`;
  if (model) return model;
  return "Assistant";
}

function entryToChatMessage(
  entry: EntryRecord,
  toolResultsByCallId: ReadonlyMap<string, IndexedToolResult>,
  matchedToolResultIds: Set<string>,
  grants: readonly ProjectEnvGrantSummary[],
): ChatMessageItem | null {
  const firstModelMessage = entry.model?.[0];

  if (isPromptEntry(entry) && firstModelMessage?.role === "user") {
    const message = userMessage(entry, firstModelMessage.content);
    return {
      ...userMessageMedia(message),
      key: `entry-${entry.id}`,
      entryId: entry.id,
      turnEndEntryId: entry.id,
      sourceConversationId: entry.conversationId,
      canEditBranch: true,
      role: "user",
      speaker: message.speaker,
      text: message.text,
      timestamp:
        typeof firstModelMessage.timestamp === "number" ? firstModelMessage.timestamp : undefined,
    };
  }

  if (AssistantEntry.is(entry) && firstModelMessage?.role === "assistant") {
    const { text, thinking, errorDetail, toolCalls } = extractAssistantContent(
      firstModelMessage,
      false,
    );
    const isError =
      firstModelMessage.stopReason === "error" || Boolean(firstModelMessage.errorMessage);
    const interrupted = isError || firstModelMessage.stopReason === "aborted";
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
        undefined,
        undefined,
        interrupted ? "cancelled" : "pending",
      );
      if (isToolCallActive(view.status)) hasIncompleteTools = true;
      return view;
    });

    return {
      // Reuse the live row and its iframes. Retried attempts can share a task ID.
      key:
        entry.byTaskId !== undefined && !interrupted
          ? `assistant-${entry.byTaskId}`
          : `entry-${entry.id}`,
      entryId: entry.id,
      turnEndEntryId,
      sourceConversationId: entry.conversationId,
      canForkAfter: !hasIncompleteTools,
      role: "assistant",
      speaker,
      text: text || (toolCallViews.length > 0 || thinking !== undefined ? "" : "（空回复）"),
      thinking,
      toolCalls: toolCallViews.length > 0 ? toolCallViews : undefined,
      errorDetail,
      timestamp:
        typeof firstModelMessage.timestamp === "number" ? firstModelMessage.timestamp : undefined,
      isError,
    };
  }

  if (ScheduleTriggerEntry.is(entry) && firstModelMessage?.role === "user") {
    const { name, label, text } = scheduleTrigger(entry.data, firstModelMessage.content);
    return {
      key: `entry-${entry.id}`,
      entryId: entry.id,
      turnEndEntryId: entry.id,
      sourceConversationId: entry.conversationId,
      role: "user",
      speaker: name || "定时任务",
      meta: label,
      text,
      timestamp: firstModelMessage.timestamp,
    };
  }

  if (EnvironmentEntry.is(entry)) {
    return {
      key: `entry-${entry.id}`,
      entryId: entry.id,
      turnEndEntryId: entry.id,
      sourceConversationId: entry.conversationId,
      role: "system",
      speaker: "环境切换",
      text: environmentChange(entry.data, grants),
      meta: entry.data.author.name,
      timestamp: firstModelMessage?.timestamp,
    };
  }
  if (ScheduleReportEntry.is(entry)) {
    const { runSeq } = entry.data;
    return {
      key: `entry-${entry.id}`,
      entryId: entry.id,
      turnEndEntryId: entry.id,
      sourceConversationId: entry.conversationId,
      role: "system",
      ...scheduleReport(entry.data),
      meta: `定时通知 · 第 ${runSeq} 次`,
      scheduleReport: true,
    };
  }

  if (UserBashEntry.is(entry)) {
    const item = userBashDataToChatMessage(`entry-${entry.id}`, entry.data, {
      entryId: entry.id,
      sourceConversationId: entry.conversationId,
    });
    if (item !== null) return item;
  }

  const compaction = extractCompactionView(entry);
  if (compaction !== undefined) {
    const timestamp = firstModelMessage?.role === "user" ? firstModelMessage.timestamp : undefined;
    return {
      key: `entry-${entry.id}`,
      entryId: entry.id,
      turnEndEntryId: entry.id,
      sourceConversationId: entry.conversationId,
      role: "system",
      speaker: "上下文压缩",
      text: "",
      compaction,
      timestamp,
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
    cacheHitRate,
  };
}

export function isCompacting(state: SessionSnapshotState) {
  return state.compactPending || (getLiveState(state.view)?.compactions?.length ?? 0) > 0;
}

export function deriveContextUsage(
  state: SessionSnapshotState,
  contextWindow?: number,
): ContextUsageInfo {
  const view = state.view;
  const compacting = isCompacting(state);
  const rawFailure = getLiveState(view)?.compactionFailure?.error;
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
      contextWindow: validWindow,
      compacted: false,
      compacting,
      compactionFailure,
    };
  }

  let tokens = 0;
  let compacted = false;
  for (let i = state.items.length - 1; i >= 0; i--) {
    const item = state.items[i];
    if (item?.kind !== "entry") continue;
    const entry = item.entry;
    if (CompactionEntry.is(entry)) {
      compacted = true;
      break;
    }
    if (ResetEntry.is(entry)) break;
    if (tokens === 0 && AssistantEntry.is(entry)) {
      const first = entry.model?.[0];
      if (
        first?.role === "assistant" &&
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
    contextWindow: validWindow,
    ratio,
    compacted,
    compacting,
    compactionFailure,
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

function committedMessages(state: SessionSnapshotState) {
  const toolResultsByCallId = new Map<string, IndexedToolResult>();
  for (const row of state.items) {
    if (row.kind !== "entry") continue;
    const entry = row.entry;
    const first = entry.model?.[0];
    if (ToolResultEntry.is(entry) && first?.role === "toolResult") {
      toolResultsByCallId.set(first.toolCallId, { entryId: entry.id, message: first });
    }
  }

  const matchedToolResultIds = new Set<string>();
  const items: ChatMessageItem[] = [];

  for (const row of state.items) {
    if (row.kind === "earlier") continue;
    if (row.kind === "gap") {
      items.push({ key: "gap-" + row.after, gap: row, role: "system", speaker: "", text: "" });
      continue;
    }
    const entry = row.entry;
    const item = entryToChatMessage(
      entry,
      toolResultsByCallId,
      matchedToolResultIds,
      state.envGrants,
    );
    if (item !== null) {
      items.push(item);
      continue;
    }

    // Fallback for orphaned tool-result entries whose assistant entry fell outside the loaded window.
    const first = entry.model?.[0];
    if (
      ToolResultEntry.is(entry) &&
      first?.role === "toolResult" &&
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
            details: first.details,
            output: output || undefined,
            images: images.length > 0 ? images : undefined,
            isError: first.isError || undefined,
            nestedCalls,
          },
        ],
        timestamp: typeof first.timestamp === "number" ? first.timestamp : undefined,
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

  const bashIds = new Set(
    items.flatMap((item) => (item.userBashRequestId ? [item.userBashRequestId] : [])),
  );
  const owners = new Map<string, number>();
  items.forEach((row, index) => {
    for (const call of row.toolCalls ?? [])
      if (isToolCallActive(call.status)) owners.set(call.callId, index);
  });
  return { items, owners, bashIds };
}

export function createMessageSelector() {
  let previous: SessionSnapshotState | undefined;
  let committed: ReturnType<typeof committedMessages> | undefined;
  let history: ChatMessageItem[] = [];
  return (state: SessionSnapshotState) => {
    const changed =
      !committed ||
      previous?.items !== state.items ||
      previous.conversations !== state.conversations ||
      previous.envGrants !== state.envGrants ||
      previous.activeConversationId !== state.activeConversationId;
    if (!committed || changed) committed = committedMessages(state);
    previous = state;
    const { owners, items, bashIds } = committed;
    const live = getLiveState(state.view);
    const slots = new Map<string, ToolSlot>();
    // The assistant may already be committed while its tool calls still run.
    // Only that suffix belongs to the live render pass.
    let start = items.length;
    for (const slot of live?.tools ?? []) {
      slots.set(slot.callId, slot);
      start = Math.min(start, owners.get(slot.callId) ?? start);
    }
    if (changed || start !== history.length)
      history = start === items.length ? items : items.slice(0, start);
    const tail = items.slice(start).map((row) => {
      if (!row.toolCalls || row.canForkAfter !== false) return row;
      const toolCalls = row.toolCalls.map((call) =>
        withProgress(
          call,
          slots.get(call.callId),
          live?.nestedTools?.filter((n) => n.parentCallId === call.callId),
        ),
      );
      return {
        ...row,
        toolCalls,
        canForkAfter: !toolCalls.some((call) => isToolCallActive(call.status)),
      };
    });
    appendLive(tail, state, slots, bashIds);
    return { history, tail };
  };
}

function appendLive(
  items: ChatMessageItem[],
  state: SessionSnapshotState,
  liveToolsByCallId: Map<string, ToolSlot>,
  bashIds: Set<string>,
) {
  const view = state.view;
  const live = getLiveState(view);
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
      key: `assistant-${live.run.taskId}`,
      role: "assistant",
      speaker,
      text: hasVisibleLiveContent
        ? partialText
        : live.generation?.retry
          ? "正在重试模型请求…"
          : "正在思考…",
      thinking: partialThinking,
      toolCalls: partialToolCalls?.length ? partialToolCalls : undefined,
      streaming: true,
    });
  }

  const seenBashRequestIds = new Set<string>();
  const inbox = getInboxState(view);
  if (inbox?.items) {
    for (const queued of inbox.items) {
      if (queued.mode === "write") {
        if (queued.entry.kind === UserBashEntry.kind) {
          const data = queued.entry.data as Partial<UserBashEntryData> | undefined;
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
      if (queued.entry?.kind === ScheduleTriggerEntry.kind) {
        const { name, label, text } = scheduleTrigger(
          queued.entry.data as ScheduleTriggerEntryData,
          queued.content,
        );
        items.push({
          key: `inbox-${queued.id}`,
          role: "user",
          speaker: name || "定时任务",
          meta: label,
          text,
          queueMode: queued.mode,
        });
        continue;
      }
      const message = userMessage(queued.entry, queued.content);
      items.push({
        ...userMessageMedia(message),
        key: `inbox-${queued.id}`,
        role: "user",
        speaker: message.speaker,
        text: message.text,
        queuedInput: message.author
          ? { authorId: message.author.id, submissionId: queued.id }
          : undefined,
        queueMode: queued.mode,
      });
    }
  }

  if (
    state.activeBash !== null &&
    !bashIds.has(state.activeBash.requestId) &&
    !seenBashRequestIds.has(state.activeBash.requestId)
  ) {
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
          output: output || undefined,
        },
      ],
    });
  }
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
    entryId: options?.entryId,
    turnEndEntryId: options?.entryId,
    sourceConversationId: options?.sourceConversationId,
    role: "user",
    speaker: username,
    text: "",
    timestamp: typeof data.at === "number" ? data.at : undefined,
    userBashRequestId: typeof data.requestId === "string" ? data.requestId : undefined,
    toolCalls: [
      {
        callId: `user-bash-${data.requestId ?? key}`,
        name: "bash",
        status,
        args: { command: data.command },
        durationMs,
        output: output || undefined,
        error: errorDetail,
        isError: isError || undefined,
      },
    ],
  };
}
