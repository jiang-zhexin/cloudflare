import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import type {
  AgentState,
  ConversationView,
  EntryRecord,
  InboxState,
  LiveState,
  ModelRef,
} from "@earendil-works/pi-durable";

import type { ConversationSummary, ServerEvent } from "@/shared/protocol.ts";

import { formatErrorMessage } from "./error-format.ts";

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "closed";

export interface ChatMessageItem {
  readonly key: string;
  readonly role: "user" | "assistant" | "system";
  readonly speaker: string;
  readonly text: string;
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
  readonly view: ConversationView | null;
  readonly olderEntries: readonly EntryRecord[];
  readonly oldestLoadedId: number | null;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly error: string | null;
}

export function createInitialSessionState(): SessionSnapshotState {
  return {
    connection: "connecting",
    conversations: [],
    activeConversationId: null,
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

function parseAttributedUserText(raw: string): { speaker: string; text: string } {
  const match = /^\[([^\]\n]+)\]\n([\s\S]*)$/.exec(raw);
  if (!match) return { speaker: "用户", text: raw };
  return { speaker: match[1] ?? "用户", text: match[2] ?? "" };
}

function extractAssistantContent(message: AssistantMessage): {
  readonly text: string;
  readonly errorDetail?: string;
} {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  const text = parts.join("");
  if (message.errorMessage) {
    const formatted = formatErrorMessage(message.errorMessage);
    return {
      text: text.length > 0 ? `${text}\n\n[错误] ${formatted.summary}` : formatted.summary,
      ...(formatted.detail === undefined ? {} : { errorDetail: formatted.detail }),
    };
  }
  if (text.length > 0) return { text };
  if (message.stopReason === "aborted") return { text: "（已停止生成）" };
  return { text: "" };
}

function isUserMessage(message: Message | undefined): message is UserMessage {
  return message?.role === "user";
}

function isAssistantMessage(message: Message | undefined): message is AssistantMessage {
  return message?.role === "assistant";
}

function entryToChatMessage(entry: EntryRecord): ChatMessageItem | null {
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
    const { text, errorDetail } = extractAssistantContent(firstModelMessage);
    const isError =
      firstModelMessage.stopReason === "error" || Boolean(firstModelMessage.errorMessage);
    const meta =
      firstModelMessage.provider && firstModelMessage.model
        ? `${firstModelMessage.provider} / ${firstModelMessage.model}`
        : undefined;
    return {
      key: `entry-${entry.id}`,
      role: "assistant",
      speaker: "Assistant",
      text: text || "（空回复）",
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
  const items: ChatMessageItem[] = [];

  for (const entry of orderedEntries) {
    const item = entryToChatMessage(entry);
    if (item !== null) items.push(item);
  }

  const live = getLiveState(view);
  const partial = live?.generation?.message as AssistantMessage | undefined;
  if (live?.run !== undefined) {
    const partialText = partial ? extractAssistantContent(partial).text : "";
    const meta =
      partial?.provider && partial?.model ? `${partial.provider} / ${partial.model}` : undefined;
    items.push({
      key: "live-stream",
      role: "assistant",
      speaker: "Assistant",
      text: partialText || (live.generation?.retry ? "正在重试模型请求…" : "正在思考…"),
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
      if (state.activeConversationId !== event.conversationId) {
        return state;
      }
      return {
        ...state,
        activeConversationId: null,
        view: null,
        olderEntries: [],
        oldestLoadedId: null,
        hasOlder: false,
        loadingOlder: false,
        error: null,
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
