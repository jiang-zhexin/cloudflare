import type { UserMessage } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai/utils/text";
import {
  CompactionEntry,
  defineEntry,
  UserEntry,
  type EntryRecord,
} from "@earendil-works/pi-durable";

import type {
  AttachmentRef,
  ScheduleReportEntryData,
  ScheduleTriggerEntryData,
  UserBashEntryData,
} from "./protocol.ts";

export type Author = { id: string; name: string };
type AppInput = { author: Author; attachments?: AttachmentRef[] };
export const AppUserEntry = defineEntry<AppInput>("app.user");
export const EnvironmentEntry = defineEntry<{ author: Author; from: string; to: string }>(
  "app.environment",
);
export const ScheduleReportEntry = defineEntry<ScheduleReportEntryData>("app.schedule-report");
export const ScheduleTriggerEntry = defineEntry<ScheduleTriggerEntryData>("app.schedule-trigger");
export const UserBashEntry = defineEntry<UserBashEntryData>("app.user-bash");

export function isPromptEntry(entry: EntryRecord) {
  return AppUserEntry.is(entry) || UserEntry.is(entry);
}

// Harness placeSummary wraps pi.compaction text for the model.
const summaryWrapper =
  /^(?:The conversation history before this point was compacted into the following summary:\s*)?<summary>\s*([\s\S]*?)\s*<\/summary>$/;

export function compactionSummary(entry: EntryRecord) {
  const first = entry.model?.[0];
  if (!CompactionEntry.is(entry) || first?.role !== "user") return;
  const raw = contentText(first.content).trim();
  return summaryWrapper.exec(raw)?.[1] ?? raw;
}

export function scheduleTrigger(data: ScheduleTriggerEntryData, content: UserMessage["content"]) {
  return {
    name: data.scheduleName.trim(),
    label: `定时唤醒 · 第 ${data.runSeq} 次`,
    // The first text block is model-only attribution, just like app.user.
    text: typeof content === "string" ? content : contentText(content.slice(1)),
  };
}

export function scheduleReport(data: ScheduleReportEntryData) {
  return {
    speaker: data.scheduleName.trim() || "定时任务",
    text: data.message.trim(),
    isError: data.level === "error",
    timestamp: data.at,
  };
}

type Entry = { kind: string; data?: unknown };

export function authorOf(entry?: Entry): Author | undefined {
  if (entry?.kind !== AppUserEntry.kind) return;
  const author = (entry.data as { author?: Partial<Author> } | undefined)?.author;
  if (typeof author?.id === "string" && typeof author.name === "string")
    return { id: author.id, name: author.name };
}

/** Only app.user reserves its first block for model attribution. */
export function userMessage(entry: Entry | undefined, content: UserMessage["content"]) {
  const author = authorOf(entry);
  const body = typeof content === "string" ? content : author ? content.slice(1) : content;
  return {
    author,
    attachments: author && entry ? (entry.data as AppInput).attachments : undefined,
    images: typeof body === "string" ? [] : body.filter((block) => block.type === "image"),
    speaker: author?.name ?? "用户",
    text: contentText(body),
  };
}
