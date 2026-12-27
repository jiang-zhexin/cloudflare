import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai/utils/text";
import {
  CompactionEntry,
  defineEntry,
  ResetEntry,
  UserEntry,
  type EntryRecord,
} from "@earendil-works/pi-durable";

import type {
  ScheduleReportEntryData,
  ScheduleTriggerEntryData,
  UserBashEntryData,
} from "./protocol.ts";

export type Author = { id: string; name: string };
export const AppUserEntry = defineEntry<{ author: Author }>("app.user");
export const ScheduleReportEntry = defineEntry<ScheduleReportEntryData>("app.schedule-report");
export const ScheduleTriggerEntry = defineEntry<ScheduleTriggerEntryData>("app.schedule-trigger");
export const UserBashEntry = defineEntry<UserBashEntryData>("app.user-bash");

export function isPromptEntry(entry: EntryRecord) {
  return AppUserEntry.is(entry) || UserEntry.is(entry);
}

// Harness summaries use a wrapped user message. Older resets can carry the same summary.
const summaryWrapper =
  /^(?:The conversation history before this point was compacted into the following summary:\s*)?<summary>\s*([\s\S]*?)\s*<\/summary>$/;

export function compactionSummary(entry: EntryRecord) {
  const first = entry.model?.[0];
  if (first?.role !== "user" || !(CompactionEntry.is(entry) || ResetEntry.is(entry))) return;
  const raw = contentText(first.content).trim();
  return summaryWrapper.exec(raw)?.[1] ?? (CompactionEntry.is(entry) ? raw : undefined);
}

export function isCompaction(entry: EntryRecord) {
  return (
    CompactionEntry.is(entry) || (ResetEntry.is(entry) && compactionSummary(entry) !== undefined)
  );
}

export function scheduleTrigger(
  data: ScheduleTriggerEntryData | undefined,
  content: UserMessage["content"],
) {
  const raw = contentText(content);
  return {
    name: typeof data?.scheduleName === "string" ? data.scheduleName.trim() : "",
    label: typeof data?.runSeq === "number" ? `定时唤醒 · 第 ${data.runSeq} 次` : "定时唤醒",
    text: raw.replace(/^\[Scheduled (?:Run|Trigger) #\d+[^\]]*\]\n+/, "").trim() || raw,
  };
}

export function scheduleReport(
  data: ScheduleReportEntryData | undefined,
  first: Message | undefined,
) {
  const fallback = first?.role === "user" ? first : undefined;
  const message = typeof data?.message === "string" ? data.message.trim() : "";
  const name = typeof data?.scheduleName === "string" ? data.scheduleName.trim() : "";
  return {
    speaker: name || "定时任务",
    text: message || (fallback ? contentText(fallback.content).trim() : ""),
    isError: data?.level === "error",
    timestamp: typeof data?.at === "number" ? data.at : fallback?.timestamp,
  };
}

type Entry = { kind: string; data?: unknown };

export function authorOf(entry?: Entry): Author | undefined {
  if (entry?.kind !== AppUserEntry.kind) return;
  const author = (entry.data as { author?: Partial<Author> } | undefined)?.author;
  if (typeof author?.id === "string" && typeof author.name === "string")
    return { id: author.id, name: author.name };
}

/** app.user reserves the first block for model attribution. Never infer identity from legacy text. */
export function userMessage(entry: Entry | undefined, content: UserMessage["content"]) {
  const author = authorOf(entry);
  const body = typeof content === "string" ? content : author ? content.slice(1) : content;
  const raw = contentText(body);
  const images = typeof body === "string" ? [] : body.filter((block) => block.type === "image");
  const legacy = author ? null : /^\[([^\]\n]+)\](?:\n([\s\S]*))?$/.exec(raw);
  return {
    author,
    images,
    speaker: author?.name ?? legacy?.[1] ?? "用户",
    text: legacy ? (legacy[2] ?? "") : raw,
  };
}
