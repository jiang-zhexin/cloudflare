import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import type { ConversationRecord, EntryRecord } from "@earendil-works/pi-durable";

import {
  SCHEDULE_REPORT_ENTRY_KIND,
  SCHEDULE_TRIGGER_ENTRY_KIND,
  USER_BASH_ENTRY_KIND,
  type ConversationParentRef,
  type ConversationSummary,
  type ConversationTreeNode,
  type ScheduleReportEntryData,
  type ScheduleTriggerEntryData,
  type UserBashEntryData,
} from "../shared/protocol.ts";

export interface ConversationMetaEntry {
  readonly title?: string;
  readonly deleted?: boolean;
  readonly standalone?: boolean;
}

export type ConversationTopologySummary = Omit<ConversationSummary, "envGrantId" | "envCwd">;

export interface TreeTopology {
  readonly summaries: readonly ConversationTopologySummary[];
  readonly summaryById: ReadonlyMap<number, ConversationTopologySummary>;
  readonly recordsById: ReadonlyMap<number, ConversationRecord>;
}

export function resolveTreeTopology(
  allRecords: readonly ConversationRecord[],
  metaMap: Readonly<Record<string, ConversationMetaEntry>>,
): TreeTopology {
  const recordsById = new Map<number, ConversationRecord>();
  for (const record of allRecords) {
    if (record.owner !== undefined) continue;
    recordsById.set(record.id, record);
  }

  const isDeleted = (id: number): boolean => Boolean(metaMap[String(id)]?.deleted);
  const isStandalone = (id: number): boolean => Boolean(metaMap[String(id)]?.standalone);

  const effectiveParentCache = new Map<number, ConversationParentRef | undefined>();
  const resolveEffectiveParent = (id: number): ConversationParentRef | undefined => {
    if (effectiveParentCache.has(id)) return effectiveParentCache.get(id);

    const record = recordsById.get(id);
    if (record?.parent === undefined) {
      effectiveParentCache.set(id, undefined);
      return undefined;
    }

    let cursorId: number = record.parent.conversationId;
    let upperAt: number = record.parent.at;
    const visited = new Set<number>([id]);

    while (!visited.has(cursorId)) {
      visited.add(cursorId);
      const ancestor = recordsById.get(cursorId);
      if (ancestor === undefined) {
        effectiveParentCache.set(id, undefined);
        return undefined;
      }
      if (!isDeleted(cursorId)) {
        const resolved: ConversationParentRef = { conversationId: cursorId, at: upperAt };
        effectiveParentCache.set(id, resolved);
        return resolved;
      }
      if (ancestor.parent === undefined) {
        effectiveParentCache.set(id, undefined);
        return undefined;
      }
      upperAt = Math.min(upperAt, ancestor.parent.at);
      cursorId = ancestor.parent.conversationId;
    }

    effectiveParentCache.set(id, undefined);
    return undefined;
  };

  const rootIdCache = new Map<number, number>();
  const resolveRootId = (id: number): number => {
    const cached = rootIdCache.get(id);
    if (cached !== undefined) return cached;

    if (isStandalone(id)) {
      rootIdCache.set(id, id);
      return id;
    }

    const parent = resolveEffectiveParent(id);
    if (parent === undefined) {
      rootIdCache.set(id, id);
      return id;
    }

    // Prevent cycles defensively.
    rootIdCache.set(id, id);
    const rootId = resolveRootId(parent.conversationId);
    rootIdCache.set(id, rootId);
    return rootId;
  };

  const summaries: ConversationTopologySummary[] = [];
  const summaryById = new Map<number, ConversationTopologySummary>();

  for (const record of recordsById.values()) {
    if (isDeleted(record.id)) continue;
    const meta = metaMap[String(record.id)];
    const effectiveParent = resolveEffectiveParent(record.id);
    const rootId = resolveRootId(record.id);
    const summary: ConversationTopologySummary = {
      id: record.id,
      rootId,
      ...(meta?.title === undefined ? {} : { title: meta.title }),
      ...(effectiveParent === undefined ? {} : { parent: effectiveParent }),
      ...(meta?.standalone ? { standalone: true } : {}),
    };
    summaries.push(summary);
    summaryById.set(summary.id, summary);
  }

  return { summaries, summaryById, recordsById };
}

export function collectCascadeDeleteIds(
  targetId: number,
  allRecords: readonly ConversationRecord[],
  metaMap: Readonly<Record<string, ConversationMetaEntry>>,
): readonly number[] {
  const { summaries } = resolveTreeTopology(allRecords, metaMap);
  const childrenByParent = new Map<number, number[]>();

  for (const summary of summaries) {
    if (summary.standalone) continue;
    const parentId = summary.parent?.conversationId;
    if (parentId === undefined) continue;
    const list = childrenByParent.get(parentId);
    if (list) list.push(summary.id);
    else childrenByParent.set(parentId, [summary.id]);
  }

  const result: number[] = [];
  const visited = new Set<number>();
  const queue: number[] = [targetId];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || visited.has(current)) continue;
    visited.add(current);
    result.push(current);
    const children = childrenByParent.get(current);
    if (children) {
      for (const childId of children) {
        if (!visited.has(childId)) queue.push(childId);
      }
    }
  }

  return result;
}

function isUserMessage(message: Message | undefined): message is UserMessage {
  return message?.role === "user";
}

function isAssistantMessage(message: Message | undefined): message is AssistantMessage {
  return message?.role === "assistant";
}

function extractUserContentSummary(content: UserMessage["content"]): {
  readonly rawText: string;
  readonly imageCount: number;
} {
  if (typeof content === "string") return { rawText: content, imageCount: 0 };
  const textParts: string[] = [];
  let imageCount = 0;
  for (const block of content) {
    if (block.type === "text") {
      textParts.push(block.text);
    } else if (block.type === "image") {
      imageCount++;
    }
  }
  return { rawText: textParts.join("\n"), imageCount };
}

function parseAttributedUser(raw: string): { speaker: string; text: string } {
  const match = /^\[([^\]\n]+)\](?:\n([\s\S]*))?$/.exec(raw);
  if (!match) return { speaker: "用户", text: raw };
  return { speaker: match[1] ?? "用户", text: match[2] ?? "" };
}

function extractSingleLinePreview(raw: string, maxLen = 110): string {
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = line
      .trim()
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+>]+(?:\s+|$)/, "")
      .replace(/\*\*(.*?)\*\*/g, "$1")
      .replace(/__(.*?)__/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length > 0) {
      return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
    }
  }
  return "";
}

function extractAssistantSummary(message: AssistantMessage): {
  readonly text: string;
  readonly toolCount: number;
  readonly model?: string;
} {
  let text = "";
  let toolCount = 0;
  for (const block of message.content) {
    if (block.type === "text" && block.text.length > 0) {
      text += block.text;
    } else if (block.type === "toolCall") {
      toolCount++;
    }
  }

  const preview =
    extractSingleLinePreview(text) ||
    (message.errorMessage ? `[错误] ${extractSingleLinePreview(message.errorMessage, 80)}` : "") ||
    (toolCount > 0 ? `调用了 ${toolCount} 个工具` : "") ||
    (message.stopReason === "aborted" ? "（已停止生成）" : "（空回复）");

  const model = message.model ? message.model : undefined;
  return {
    text: preview,
    toolCount,
    ...(model === undefined ? {} : { model }),
  };
}

interface MutableTurnNode {
  id: string;
  entryId: number;
  forkAtEntryId: number;
  conversationId: number;
  role: "user" | "assistant" | "system";
  speaker: string;
  preview: string;
  replyPreview?: string;
  replyEntryId?: number;
  toolCount: number;
  model?: string;
  timestamp?: number;
}

export function summarizeEntriesToTreeNodes(
  conversationId: number,
  ownEntries: readonly EntryRecord[],
  forkAtEntryIds: ReadonlySet<number>,
): readonly ConversationTreeNode[] {
  const nodes: MutableTurnNode[] = [];
  let activeTurn: MutableTurnNode | null = null;

  for (const entry of ownEntries) {
    const first = entry.model?.[0];

    if (entry.kind === "pi.user" && isUserMessage(first)) {
      const { rawText, imageCount } = extractUserContentSummary(first.content);
      const { speaker, text } = parseAttributedUser(rawText);
      const textPreview = extractSingleLinePreview(text);
      const imageLabel =
        imageCount === 0 ? "" : imageCount === 1 ? "[图片]" : `[${imageCount} 张图片]`;
      const preview =
        textPreview && imageLabel
          ? `${imageLabel} ${textPreview}`
          : textPreview || imageLabel || "（空消息）";
      const node: MutableTurnNode = {
        id: `turn-${entry.id}`,
        entryId: entry.id,
        forkAtEntryId: entry.id,
        conversationId,
        role: "user",
        speaker,
        preview,
        toolCount: 0,
        ...(typeof first.timestamp === "number" ? { timestamp: first.timestamp } : {}),
      };
      nodes.push(node);
      activeTurn = node;
      continue;
    }

    if (entry.kind === "pi.assistant" && isAssistantMessage(first)) {
      const summary = extractAssistantSummary(first);
      if (activeTurn !== null && activeTurn.role === "user") {
        activeTurn.forkAtEntryId = entry.id;
        activeTurn.replyEntryId = entry.id;
        activeTurn.replyPreview = summary.text;
        activeTurn.toolCount += summary.toolCount;
        if (summary.model !== undefined) activeTurn.model = summary.model;
      } else {
        const node: MutableTurnNode = {
          id: `turn-${entry.id}`,
          entryId: entry.id,
          forkAtEntryId: entry.id,
          conversationId,
          role: "assistant",
          speaker: "Assistant",
          preview: summary.text,
          toolCount: summary.toolCount,
          ...(summary.model === undefined ? {} : { model: summary.model }),
          ...(typeof first.timestamp === "number" ? { timestamp: first.timestamp } : {}),
        };
        nodes.push(node);
        activeTurn = node;
      }
      continue;
    }

    if (entry.kind === "pi.tool-result") {
      if (activeTurn !== null) {
        activeTurn.forkAtEntryId = entry.id;
      }
      continue;
    }

    if (entry.kind === SCHEDULE_TRIGGER_ENTRY_KIND && isUserMessage(first)) {
      const data = entry.data as Partial<ScheduleTriggerEntryData> | undefined;
      const { rawText } = extractUserContentSummary(first.content);
      const cleaned = rawText.replace(/^\[Scheduled (?:Run|Trigger) #\d+[^\]]*\]\n+/, "").trim();
      const runLabel =
        typeof data?.runSeq === "number" ? `定时唤醒 · 第 ${data.runSeq} 次` : "定时唤醒";
      const speaker =
        typeof data?.scheduleName === "string" && data.scheduleName.trim().length > 0
          ? `${data.scheduleName.trim()} · ${runLabel}`
          : runLabel;
      const preview = extractSingleLinePreview(cleaned || rawText) || runLabel;
      const node: MutableTurnNode = {
        id: `turn-${entry.id}`,
        entryId: entry.id,
        forkAtEntryId: entry.id,
        conversationId,
        role: "user",
        speaker,
        preview,
        toolCount: 0,
        ...(typeof first.timestamp === "number" ? { timestamp: first.timestamp } : {}),
      };
      nodes.push(node);
      activeTurn = node;
      continue;
    }

    if (entry.kind === SCHEDULE_REPORT_ENTRY_KIND) {
      activeTurn = null;
      const data = entry.data as Partial<ScheduleReportEntryData> | undefined;
      const speaker =
        typeof data?.scheduleName === "string" && data.scheduleName.trim().length > 0
          ? data.scheduleName.trim()
          : "定时任务";
      const message = typeof data?.message === "string" ? data.message : "";
      const prefix = data?.level === "error" ? "[错误] " : "";
      const preview = `${prefix}${extractSingleLinePreview(message) || "定时通知"}`;
      nodes.push({
        id: `turn-${entry.id}`,
        entryId: entry.id,
        forkAtEntryId: entry.id,
        conversationId,
        role: "system",
        speaker,
        preview,
        toolCount: 0,
        ...(typeof data?.at === "number" ? { timestamp: data.at } : {}),
      });
      continue;
    }

    if (entry.kind === USER_BASH_ENTRY_KIND) {
      activeTurn = null;
      const data = entry.data as Partial<UserBashEntryData> | undefined;
      const speaker =
        typeof data?.username === "string" && data.username.trim().length > 0
          ? data.username.trim()
          : "命令";
      const command = typeof data?.command === "string" ? data.command : "";
      const prefix = data?.excludeFromContext ? "!! " : "! ";
      const preview = `${prefix}${extractSingleLinePreview(command) || "shell"}`;
      nodes.push({
        id: `turn-${entry.id}`,
        entryId: entry.id,
        forkAtEntryId: entry.id,
        conversationId,
        role: "system",
        speaker,
        preview,
        toolCount: 0,
        ...(typeof data?.at === "number" ? { timestamp: data.at } : {}),
      });
      continue;
    }

    if (entry.kind === "pi.compaction" || entry.kind === "pi.reset") {
      activeTurn = null;
      const firstModel = entry.model?.[0];
      const resetText =
        entry.kind === "pi.reset" && isUserMessage(firstModel)
          ? extractUserContentSummary(firstModel.content).rawText
          : "";
      const isSummaryReset = resetText.includes("<summary>");
      nodes.push({
        id: `turn-${entry.id}`,
        entryId: entry.id,
        forkAtEntryId: entry.id,
        conversationId,
        role: "system",
        speaker: "系统",
        preview:
          entry.kind === "pi.compaction" || isSummaryReset ? "上下文已压缩摘要" : "上下文已重置",
        toolCount: 0,
      });
    }
  }

  return nodes.map((node) => {
    let isForkPoint = false;
    for (const forkAt of forkAtEntryIds) {
      if (forkAt >= node.entryId && forkAt <= node.forkAtEntryId) {
        isForkPoint = true;
        break;
      }
    }
    return {
      id: node.id,
      entryId: node.entryId,
      forkAtEntryId: node.forkAtEntryId,
      conversationId: node.conversationId,
      role: node.role,
      speaker: node.speaker,
      preview: node.preview,
      ...(node.replyPreview === undefined ? {} : { replyPreview: node.replyPreview }),
      ...(node.replyEntryId === undefined ? {} : { replyEntryId: node.replyEntryId }),
      ...(node.toolCount > 0 ? { toolCount: node.toolCount } : {}),
      ...(node.model === undefined ? {} : { model: node.model }),
      ...(node.timestamp === undefined ? {} : { timestamp: node.timestamp }),
      ...(isForkPoint ? { isForkPoint: true } : {}),
    };
  });
}
