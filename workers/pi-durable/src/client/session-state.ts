import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import type {
  AssistantMessage,
  Message,
  ModelThinkingLevel,
  ToolCall,
  ToolResultMessage,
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
} from "@earendil-works/pi-durable";
import type { CodemodeNestedCall } from "@earendil-works/pi-durable/codemode";

import type { ConversationSummary, ServerEvent } from "@/shared/protocol.ts";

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

export interface NestedToolCallView {
  readonly key: string;
  readonly name: string;
  readonly argsPreview?: string;
  readonly status: ToolCallStatus;
  readonly durationMs?: number;
  readonly error?: string;
}

export interface ToolCallView {
  readonly callId: string;
  readonly name: string;
  readonly status: ToolCallStatus;
  readonly code?: string;
  readonly argsText?: string;
  readonly output?: string;
  readonly isError?: boolean;
  readonly nestedCalls?: readonly NestedToolCallView[];
}

export interface ThinkingView {
  readonly text: string;
  readonly redacted?: boolean;
  readonly active?: boolean;
  readonly tokens?: number;
  readonly level?: ModelThinkingLevel;
}

export interface ChatMessageItem {
  readonly key: string;
  readonly role: "user" | "assistant" | "system";
  readonly speaker: string;
  readonly text: string;
  readonly thinking?: ThinkingView;
  readonly toolCalls?: readonly ToolCallView[];
  readonly errorDetail?: string;
  readonly timestamp?: number;
  readonly streaming?: boolean;
  readonly queued?: boolean;
  readonly isError?: boolean;
  readonly meta?: string;
}

export interface SessionSnapshotState {
  readonly connection: ConnectionStatus;
  readonly conversations: readonly ConversationSummary[];
  readonly activeConversationId: number | null;
  readonly pendingConversationId: number | null;
  readonly view: ConversationView | null;
  readonly olderEntries: readonly EntryRecord[];
  readonly oldestLoadedId: number | null;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly error: string | null;
}

export function createInitialSessionState(
  initialConversationId: number | null = null,
): SessionSnapshotState {
  return {
    connection: "connecting",
    conversations: [],
    activeConversationId: null,
    pendingConversationId: initialConversationId,
    view: null,
    olderEntries: [],
    oldestLoadedId: null,
    hasOlder: false,
    loadingOlder: false,
    error: null,
  };
}

function extractUserText(content: UserMessage["content"]): string {
  if (typeof content === "string") return content;
  return content.map((block) => (block.type === "text" ? block.text : "[图片]")).join("\n");
}

const CODEMODE_OUTPUT_HEADER_RE = /^Script (?:completed|failed)\nWall time [^\n]+\nOutput:\n$/;

function extractToolResultText(content: ToolResultMessage["content"], toolName?: string): string {
  const blocks =
    toolName === "codemode" &&
    content[0]?.type === "text" &&
    CODEMODE_OUTPUT_HEADER_RE.test(content[0].text)
      ? content.slice(1)
      : content;

  return blocks
    .map((block) => (block.type === "text" ? block.text : `[图片: ${block.mimeType}]`))
    .join("\n")
    .trim();
}

function parseAttributedUserText(raw: string): { speaker: string; text: string } {
  const match = /^\[([^\]\n]+)\]\n([\s\S]*)$/.exec(raw);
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

function formatCompactArgs(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  try {
    const serialized = JSON.stringify(args);
    if (!serialized || serialized === "{}") return undefined;
    return serialized.length > 160 ? `${serialized.slice(0, 157)}...` : serialized;
  } catch {
    return undefined;
  }
}

function formatPrettyArgs(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  try {
    const serialized = JSON.stringify(args, null, 2);
    if (!serialized || serialized === "{}") return undefined;
    return serialized;
  } catch {
    return undefined;
  }
}

function extractCodemodeDetailsCalls(details: unknown): readonly NestedToolCallView[] | undefined {
  if (typeof details !== "object" || details === null || !("calls" in details)) {
    return undefined;
  }
  const rawCalls = (details as { calls?: unknown }).calls;
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return undefined;

  const result: NestedToolCallView[] = [];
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
      key: `c-${call.id}`,
      name: call.name,
      ...(typeof call.args === "string" && call.args.length > 0 ? { argsPreview: call.args } : {}),
      status,
      ...(typeof call.durationMs === "number" ? { durationMs: call.durationMs } : {}),
      ...(typeof call.error === "string" && call.error.length > 0 ? { error: call.error } : {}),
    });
  }
  return result.length > 0 ? result : undefined;
}

function mapLiveNestedSlots(
  slots: readonly NestedToolSlot[] | undefined,
): readonly NestedToolCallView[] | undefined {
  if (!slots || slots.length === 0) return undefined;
  return slots.map((slot) => {
    const status: ToolCallStatus =
      slot.status === "done" ? (slot.summary?.isError ? "error" : "ok") : slot.status;
    const argsPreview = formatCompactArgs(slot.arguments);
    return {
      key: slot.callId,
      name: slot.name,
      ...(argsPreview === undefined ? {} : { argsPreview }),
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
  const isCodemode = call.name === "codemode";
  const rawCode =
    isCodemode && typeof call.arguments?.code === "string" ? call.arguments.code : undefined;
  const argsText = isCodemode ? undefined : formatPrettyArgs(call.arguments);

  if (result !== undefined) {
    const output = extractToolResultText(result.content, call.name);
    const nestedCalls = extractCodemodeDetailsCalls(result.details);
    return {
      callId: call.id,
      name: call.name,
      status: result.isError ? "error" : "ok",
      ...(rawCode === undefined ? {} : { code: rawCode }),
      ...(argsText === undefined ? {} : { argsText }),
      ...(output.length > 0 ? { output } : {}),
      ...(result.isError ? { isError: true } : {}),
      ...(nestedCalls === undefined ? {} : { nestedCalls }),
    };
  }

  if (liveSlot !== undefined) {
    const status: ToolCallStatus = liveSlot.status === "done" ? "ok" : liveSlot.status;
    const nestedCalls = mapLiveNestedSlots(liveNested);
    return {
      callId: call.id,
      name: call.name,
      status,
      ...(rawCode === undefined ? {} : { code: rawCode }),
      ...(argsText === undefined ? {} : { argsText }),
      ...(liveSlot.output !== undefined && liveSlot.output.length > 0
        ? { output: liveSlot.output }
        : {}),
      ...(nestedCalls === undefined ? {} : { nestedCalls }),
    };
  }

  return {
    callId: call.id,
    name: call.name,
    status: "pending",
    ...(rawCode === undefined ? {} : { code: rawCode }),
    ...(argsText === undefined ? {} : { argsText }),
  };
}

function entryToChatMessage(
  entry: EntryRecord,
  toolResultsByCallId: ReadonlyMap<string, ToolResultMessage>,
  liveToolsByCallId: ReadonlyMap<string, ToolSlot>,
  liveNestedByParent: ReadonlyMap<string, readonly NestedToolSlot[]>,
  matchedToolResultIds: Set<string>,
): ChatMessageItem | null {
  const firstModelMessage = entry.model?.[0];

  if (entry.kind === "pi.user" && isUserMessage(firstModelMessage)) {
    const raw = extractUserText(firstModelMessage.content);
    const { speaker, text } = parseAttributedUserText(raw);
    return {
      key: `entry-${entry.id}`,
      role: "user",
      speaker,
      text,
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
    const meta =
      firstModelMessage.provider && firstModelMessage.model
        ? `${firstModelMessage.provider} / ${firstModelMessage.model}`
        : undefined;

    const toolCallViews = toolCalls.map((call) => {
      const result = toolResultsByCallId.get(call.id);
      if (result !== undefined) {
        matchedToolResultIds.add(call.id);
      }
      return buildToolCallView(
        call,
        result,
        liveToolsByCallId.get(call.id),
        liveNestedByParent.get(call.id),
      );
    });

    return {
      key: `entry-${entry.id}`,
      role: "assistant",
      speaker: "Assistant",
      text: text || (toolCallViews.length > 0 || thinking !== undefined ? "" : "（空回复）"),
      ...(thinking === undefined ? {} : { thinking }),
      ...(toolCallViews.length > 0 ? { toolCalls: toolCallViews } : {}),
      ...(errorDetail === undefined ? {} : { errorDetail }),
      ...(typeof firstModelMessage.timestamp === "number"
        ? { timestamp: firstModelMessage.timestamp }
        : {}),
      isError,
      ...(meta === undefined ? {} : { meta }),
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

  const toolResultsByCallId = new Map<string, ToolResultMessage>();
  for (const entry of orderedEntries) {
    const first = entry.model?.[0];
    if (entry.kind === "pi.tool-result" && isToolResultMessage(first)) {
      toolResultsByCallId.set(first.toolCallId, first);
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
      const output = extractToolResultText(first.content, first.toolName);
      const nestedCalls = extractCodemodeDetailsCalls(first.details);
      items.push({
        key: `entry-${entry.id}`,
        role: "assistant",
        speaker: "Assistant",
        text: "",
        toolCalls: [
          {
            callId: first.toolCallId,
            name: first.toolName,
            status: first.isError ? "error" : "ok",
            ...(output.length > 0 ? { output } : {}),
            ...(first.isError ? { isError: true } : {}),
            ...(nestedCalls === undefined ? {} : { nestedCalls }),
          },
        ],
        ...(typeof first.timestamp === "number" ? { timestamp: first.timestamp } : {}),
      });
    }
  }

  const partial = live?.generation?.message as AssistantMessage | undefined;
  const hasRunningTools = (live?.tools?.length ?? 0) > 0;
  if (live?.run !== undefined && (live.generation !== undefined || !hasRunningTools)) {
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
    const meta =
      partial?.provider && partial?.model ? `${partial.provider} / ${partial.model}` : undefined;
    items.push({
      key: "live-stream",
      role: "assistant",
      speaker: "Assistant",
      text: hasVisibleLiveContent
        ? partialText
        : live.generation?.retry
          ? "正在重试模型请求…"
          : "正在思考…",
      ...(partialThinking === undefined ? {} : { thinking: partialThinking }),
      ...(partialToolCalls && partialToolCalls.length > 0 ? { toolCalls: partialToolCalls } : {}),
      streaming: true,
      ...(meta === undefined ? {} : { meta }),
    });
  }

  const inbox = getInboxState(view);
  if (inbox?.items) {
    for (const queued of inbox.items) {
      if (queued.mode === "write") continue;
      const raw = extractUserText(queued.content as UserMessage["content"]);
      const { speaker, text } = parseAttributedUserText(raw);
      items.push({
        key: `inbox-${queued.id}`,
        role: "user",
        speaker,
        text,
        queued: true,
      });
    }
  }

  return items;
}

export function applyServerEvent(
  state: SessionSnapshotState,
  event: ServerEvent,
): SessionSnapshotState {
  switch (event.type) {
    case "session.snapshot":
      return {
        ...state,
        conversations: event.conversations,
      };

    case "conversation.view": {
      const sameConversation = state.activeConversationId === event.conversationId;
      const olderEntries = sameConversation ? state.olderEntries : [];
      const firstEntryId = olderEntries[0]?.id ?? event.view.entries[0]?.id ?? null;
      const hasOlder =
        event.view.before !== undefined &&
        (olderEntries.length === 0 || (firstEntryId !== null && firstEntryId > 1));
      return {
        ...state,
        activeConversationId: event.conversationId,
        pendingConversationId: null,
        view: event.view,
        olderEntries,
        oldestLoadedId: firstEntryId,
        hasOlder,
        loadingOlder: false,
        error: null,
      };
    }

    case "conversation.ops": {
      if (state.activeConversationId !== event.conversationId || state.view === null) {
        return state;
      }
      const nextView = applyImmutable<ConversationView>(state.view, event.ops as readonly Op[]);
      return {
        ...state,
        view: nextView,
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
              error: null,
            }
          : {}),
      };
    }

    case "command.result": {
      if (!event.ok) {
        return {
          ...state,
          loadingOlder: false,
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
        return {
          ...state,
          olderEntries: ordered,
          oldestLoadedId: ordered[0]?.id ?? state.oldestLoadedId,
          hasOlder: event.page.next !== undefined,
          loadingOlder: false,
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
