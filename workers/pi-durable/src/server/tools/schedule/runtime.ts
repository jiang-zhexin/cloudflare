import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { ToolCall } from "@earendil-works/pi-ai";
import {
  type CodemodeDeclaredTool,
  type CodemodeHostCall,
  type CodemodeOutcome,
  type CodemodeResult,
  type CodemodeSandboxBase,
  toCodemodeIdentifier,
} from "@earendil-works/pi-codemode/portable";
import {
  defineDoc,
  defineEntry,
  defineExtension,
  defineSignal,
  defineTask,
  NestedCallDoc,
  ToolTask,
  type Agent,
  type ConversationHandle,
  type Extension,
  type JsonObject,
  type NestedToolExecutionResult,
  type RunningTask,
  type SubmissionId,
  type TaskId,
  type TaskRuntime,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import { int, obj, oneOf } from "@earendil-works/pi-schema";

import {
  SCHEDULE_REPORT_ENTRY_KIND,
  SCHEDULE_TRIGGER_ENTRY_KIND,
  type ScheduleReportEntryData,
  type ScheduleReportLevel,
  type ScheduleTriggerEntryData,
} from "@/shared/protocol.ts";

export const SCHEDULE_TOOL_NAME = "schedule";
export const SCHEDULE_TASK_NAME = "app.schedule.runner";
export const SCHEDULE_RUNTIME_EXTENSION_NAME = "app:schedule-runtime";

export const MIN_SCHEDULE_INTERVAL_MS = 60 * 60_000;
export const MAX_ACTIVE_SCHEDULES_PER_CONVERSATION = 10;
export const MAX_CONSECUTIVE_ERRORS = 3;
export const WATCHDOG_TIMEOUT_MS = 30_000;
const MAX_RECENT_LOGS = 10;
const MAX_LOG_SUMMARY_CHARS = 300;
export const MAX_SCRIPT_CHARS = 32_000;
export const MAX_PROMPT_CHARS = 16_000;
const MAX_WAKE_DATA_CHARS = 12_000;
const MAX_REPORT_CHARS = 16_000;
const CODEMODE_INTERNAL_PREFIX = "pi.codemode.";

export type ScheduleStatus = "active" | "paused" | "tripped" | "completed";
export type ScheduleMode = "once" | "interval";
export type ScheduleDelivery = "wake" | "notify";

export type ScheduleLogEntry = {
  at: number;
  durationMs: number;
  outcome: "wake" | "notify" | "sleep" | "stop" | "error";
  summary?: string;
  runSeq?: number;
};

export type ScheduleRecord = {
  id: string;
  name: string;
  prompt?: string;
  delivery?: ScheduleDelivery;
  mode: ScheduleMode;
  intervalMs?: number;
  pauseOnTrigger: boolean;
  script?: string;
  store: Record<string, JsonValue>;
  status: ScheduleStatus;
  taskId?: TaskId;
  wakeKey?: string;
  createdAt: number;
  updatedAt: number;
  nextRunAt?: number;
  expiresAt?: number;
  maxTriggers?: number;
  lastRunSeq?: number;
  checkCount: number;
  triggerCount: number;
  consecutiveErrors: number;
  lastCheckAt?: number;
  lastTriggerAt?: number;
  lastError?: string;
  recentLogs: ScheduleLogEntry[];
};

export type ScheduleDocState = {
  schedules: Record<string, ScheduleRecord>;
};

export const ScheduleReportEntry = defineEntry<ScheduleReportEntryData>(SCHEDULE_REPORT_ENTRY_KIND);
export const ScheduleTriggerEntry = defineEntry<ScheduleTriggerEntryData>(
  SCHEDULE_TRIGGER_ENTRY_KIND,
);

/**
 * Conversation durable schedule registry.
 * `fork: "initial"` ensures forked conversations do not inherit active background alarms.
 */
export const ScheduleDoc = defineDoc<ScheduleDocState>({
  kind: "app.schedules",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ schedules: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 32,
});

export const ScheduleControlSignal = defineSignal({
  name: "app.schedule.control",
  version: 1,
  schema: obj({
    action: oneOf(["refresh", "run_now", "stop"] as const),
    at: int(),
  }),
});

type ScheduleRunnerInput = {
  scheduleId: string;
};

type ScheduleRunnerCheckpoint =
  | {
      phase: "sleep";
      seq: number;
    }
  | {
      phase: "run";
      seq: number;
      runSeq: number;
    };

type ScheduleRunnerResult = {
  reason: "completed" | "deleted" | "stopped" | "aborted";
};

export function resolveDelivery(value: ScheduleDelivery | undefined): ScheduleDelivery {
  return value === "notify" ? "notify" : "wake";
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

export function parseTimestamp(
  value: string | number | undefined,
  fieldName: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`${fieldName} must be a positive Unix timestamp in milliseconds.`);
    }
    return Math.floor(value);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`${fieldName} must be a positive Unix timestamp in milliseconds.`);
    }
    return parsed;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${fieldName} must be a valid ISO-8601 date string or Unix ms timestamp.`);
  }
  return parsed;
}

function toJsonValueSafe(value: unknown): JsonValue {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return null;
    return JSON.parse(serialized) as JsonValue;
  } catch {
    return String(value);
  }
}

export function normalizeStoreObject(raw: unknown): Record<string, JsonValue> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("store must be a JSON object.");
  }
  const json = toJsonValueSafe(raw);
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new Error("store must be a JSON object.");
  }
  return json as Record<string, JsonValue>;
}

function appendLog(record: ScheduleRecord, entry: ScheduleLogEntry): void {
  record.recentLogs.push(entry);
  if (record.recentLogs.length > MAX_RECENT_LOGS) {
    record.recentLogs.splice(0, record.recentLogs.length - MAX_RECENT_LOGS);
  }
}

function isTextBlock(item: unknown): item is { type: "text"; text: string } {
  return (
    typeof item === "object" &&
    item !== null &&
    (item as { type?: unknown }).type === "text" &&
    typeof (item as { text?: unknown }).text === "string"
  );
}

function textOfToolOutput(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.flatMap((item) => (isTextBlock(item) ? [item.text] : [])).join("\n");
}

function outcomeFromNestedResult(
  name: string,
  structured: boolean,
  result: NestedToolExecutionResult,
): CodemodeOutcome {
  const value = structured ? result.structuredOutput : textOfToolOutput(result.structuredOutput);
  if (!result.isError || (structured && value !== undefined)) {
    return { ok: true, value };
  }
  const message = structured ? "" : typeof value === "string" ? value : "";
  const diagnostics = result.diagnostics
    .filter((diagnostic) => diagnostic.severity === "error")
    .map((diagnostic) => diagnostic.message)
    .join("\n");
  return {
    ok: false,
    message: message || diagnostics || `Tool ${name} failed`,
    ...(value === undefined ? {} : { properties: { structuredOutput: value } }),
  };
}

function normalizeToolArgs(raw: unknown): JsonObject {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return copyJson(raw as JsonObject, { omitUndefinedProperties: true }) as JsonObject;
  }
  throw new Error("Tool arguments must be a JSON object.");
}

function collectWatchdogTools(agent: Agent): {
  readonly declared: CodemodeDeclaredTool[];
  readonly byName: Map<string, ToolRegistration>;
} {
  const declared: CodemodeDeclaredTool[] = [];
  const byName = new Map<string, ToolRegistration>();
  for (const tool of agent.callable) {
    if (
      tool.name === CODEMODE_TOOL_NAME ||
      tool.name === SCHEDULE_TOOL_NAME ||
      tool.name.startsWith(CODEMODE_INTERNAL_PREFIX)
    ) {
      continue;
    }
    if (byName.has(tool.name)) continue;
    byName.set(tool.name, tool);
    declared.push({
      name: tool.name,
      jsName: toCodemodeIdentifier(tool.name),
      ...(tool.description ? { description: truncateText(tool.description, 200) } : {}),
    });
  }
  return { declared, byName };
}

type WatchdogDecision =
  | {
      readonly kind: "sleep";
      readonly summary?: string;
      readonly nextDelayMs?: number;
    }
  | {
      readonly kind: "fire";
      readonly delivery?: ScheduleDelivery;
      readonly message?: string;
      readonly data?: JsonValue;
      readonly level?: ScheduleReportLevel;
      readonly nextDelayMs?: number;
      readonly pause?: boolean;
      readonly stop?: boolean;
    }
  | {
      readonly kind: "stop";
      readonly reason?: string;
    };

export interface WatchdogExecutionOutcome {
  readonly ok: boolean;
  readonly decision?: WatchdogDecision;
  readonly error?: string;
  readonly storeUpdates?: {
    readonly set: Record<string, JsonValue>;
    readonly delete: readonly string[];
  };
  readonly outputPreview?: string;
  readonly callsCount: number;
  readonly durationMs: number;
}

function parseDeliveryHint(value: unknown): ScheduleDelivery | undefined {
  if (value === "wake") return "wake";
  if (value === "notify" || value === "context" || value === "report") return "notify";
  return undefined;
}

function parseWatchdogDecision(value: unknown): WatchdogDecision {
  if (value === undefined || value === null || value === false) {
    return { kind: "sleep" };
  }
  if (value === true) {
    return { kind: "fire" };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length === 0 ? { kind: "sleep" } : { kind: "fire", message: trimmed };
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    const objVal = value as Record<string, unknown>;
    const rawNextDelay = objVal.nextDelayMs;
    const nextDelayMs =
      typeof rawNextDelay === "number" && Number.isFinite(rawNextDelay) && rawNextDelay > 0
        ? Math.max(MIN_SCHEDULE_INTERVAL_MS, Math.floor(rawNextDelay))
        : undefined;
    const pause = objVal.pause === true ? true : undefined;
    const stop = objVal.stop === true ? true : undefined;
    const level: ScheduleReportLevel | undefined =
      objVal.level === "error" ? "error" : objVal.level === "info" ? "info" : undefined;
    const data = objVal.data === undefined ? undefined : toJsonValueSafe(objVal.data);
    const baseMessage =
      typeof objVal.message === "string" && objVal.message.trim().length > 0
        ? objVal.message.trim()
        : undefined;

    const notifyRaw = objVal.notify !== undefined ? objVal.notify : objVal.report;
    const notifyText =
      typeof notifyRaw === "string" && notifyRaw.trim().length > 0 ? notifyRaw.trim() : undefined;
    if (notifyText !== undefined || notifyRaw === true) {
      const message = notifyText ?? baseMessage;
      return {
        kind: "fire",
        delivery: "notify",
        ...(message === undefined ? {} : { message }),
        ...(data === undefined ? {} : { data }),
        ...(level === undefined ? {} : { level }),
        ...(nextDelayMs === undefined ? {} : { nextDelayMs }),
        ...(pause === undefined ? {} : { pause }),
        ...(stop === undefined ? {} : { stop }),
      };
    }

    const wakeText =
      typeof objVal.wake === "string" && objVal.wake.trim().length > 0
        ? objVal.wake.trim()
        : undefined;
    if (wakeText !== undefined || objVal.wake === true) {
      const message = wakeText ?? baseMessage;
      return {
        kind: "fire",
        delivery: "wake",
        ...(message === undefined ? {} : { message }),
        ...(data === undefined ? {} : { data }),
        ...(level === undefined ? {} : { level }),
        ...(nextDelayMs === undefined ? {} : { nextDelayMs }),
        ...(pause === undefined ? {} : { pause }),
        ...(stop === undefined ? {} : { stop }),
      };
    }

    const deliveryHint = parseDeliveryHint(objVal.delivery);
    if (
      objVal.trigger === true ||
      (deliveryHint !== undefined && objVal.trigger !== false && objVal.wake !== false)
    ) {
      return {
        kind: "fire",
        ...(deliveryHint === undefined ? {} : { delivery: deliveryHint }),
        ...(baseMessage === undefined ? {} : { message: baseMessage }),
        ...(data === undefined ? {} : { data }),
        ...(level === undefined ? {} : { level }),
        ...(nextDelayMs === undefined ? {} : { nextDelayMs }),
        ...(pause === undefined ? {} : { pause }),
        ...(stop === undefined ? {} : { stop }),
      };
    }

    if (stop === true) {
      const reason =
        typeof objVal.reason === "string" && objVal.reason.trim().length > 0
          ? objVal.reason.trim()
          : typeof objVal.summary === "string" && objVal.summary.trim().length > 0
            ? objVal.summary.trim()
            : undefined;
      return { kind: "stop", ...(reason === undefined ? {} : { reason }) };
    }

    const summary =
      typeof objVal.summary === "string" && objVal.summary.trim().length > 0
        ? objVal.summary.trim()
        : typeof objVal.reason === "string" && objVal.reason.trim().length > 0
          ? objVal.reason.trim()
          : undefined;
    return {
      kind: "sleep",
      ...(summary === undefined ? {} : { summary }),
      ...(nextDelayMs === undefined ? {} : { nextDelayMs }),
    };
  }
  return { kind: "fire", data: toJsonValueSafe(value) };
}

function summarizeWatchdogOutput(result: CodemodeResult): string | undefined {
  const parts = result.output
    .filter((item): item is Extract<typeof item, { type: "text" }> => item.type === "text")
    .map((item) => item.text.trim())
    .filter((line) => line.length > 0);
  if (parts.length === 0) return undefined;
  return truncateText(parts.join("\n"), MAX_LOG_SUMMARY_CHARS);
}

export interface WatchdogScheduleInfo {
  readonly id: string;
  readonly name: string;
  readonly mode: ScheduleMode;
  readonly delivery: ScheduleDelivery;
  readonly intervalMs?: number;
  readonly checkCount: number;
  readonly triggerCount: number;
  readonly lastCheckAt?: number;
  readonly lastTriggerAt?: number;
  readonly now: number;
}

export async function runWatchdogScript(options: {
  readonly sandbox: CodemodeSandboxBase;
  readonly code: string;
  readonly agent: Agent;
  readonly store: Readonly<Record<string, JsonValue>>;
  readonly scheduleInfo: WatchdogScheduleInfo;
  readonly now: () => number;
  readonly signal?: AbortSignal;
  readonly callTool: (
    tool: ToolRegistration,
    callId: number,
    args: JsonObject,
    signal: AbortSignal,
  ) => Promise<NestedToolExecutionResult>;
}): Promise<WatchdogExecutionOutcome> {
  const startedAt = options.now();
  const { declared, byName } = collectWatchdogTools(options.agent);
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) {
    controller.abort(options.signal.reason);
  } else {
    options.signal?.addEventListener("abort", onParentAbort, { once: true });
  }

  let nextSeq = 0;
  let callsCount = 0;
  const seed = crypto.getRandomValues(new Uint32Array(1))[0] ?? 1;

  try {
    let run!: ReturnType<CodemodeSandboxBase["start"]>;

    const deliverOutcome = (callId: number, outcome: CodemodeOutcome): void => {
      if (run.finished || controller.signal.aborted) return;
      nextSeq += 1;
      try {
        run.deliver(nextSeq, options.now(), callId, outcome);
      } catch {
        // The VM already finished or aborted.
      }
    };

    const handleCall = (call: CodemodeHostCall): void => {
      if (call.target === "global") {
        if (call.name === "getScheduleInfo") {
          deliverOutcome(call.id, { ok: true, value: options.scheduleInfo });
          return;
        }
        deliverOutcome(call.id, { ok: false, message: `Unknown global: ${call.name}` });
        return;
      }

      const tool = byName.get(call.name);
      if (tool === undefined) {
        deliverOutcome(call.id, {
          ok: false,
          message: `Tool ${call.name} is not available in watchdog scripts.`,
        });
        return;
      }

      let args: JsonObject;
      try {
        args = normalizeToolArgs(call.args);
      } catch (error) {
        deliverOutcome(call.id, {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      callsCount += 1;
      const structured = tool.structuredOutputSchema !== undefined;
      void options.callTool(tool, call.id, args, controller.signal).then(
        (nestedResult) => {
          deliverOutcome(call.id, outcomeFromNestedResult(tool.name, structured, nestedResult));
        },
        (error) => {
          deliverOutcome(call.id, {
            ok: false,
            message: error instanceof Error ? error.message : String(error),
          });
        },
      );
    };

    run = options.sandbox.start(options.code, {
      startedAt,
      seed,
      tools: declared,
      globals: [{ name: "getScheduleInfo", spread: false }],
      store: copyJson(options.store as JsonObject, {
        omitUndefinedProperties: true,
      }) as Readonly<Record<string, unknown>>,
      timeoutMs: WATCHDOG_TIMEOUT_MS,
      signal: controller.signal,
      onCall: handleCall,
    });

    const result = await run.result;
    const durationMs = Math.max(0, options.now() - startedAt);
    const outputPreview = summarizeWatchdogOutput(result);

    if (!result.ok) {
      const errorText = result.error.name
        ? `${result.error.name}: ${result.error.message}`
        : result.error.message;
      return {
        ok: false,
        error: truncateText(errorText, 500),
        ...(outputPreview === undefined ? {} : { outputPreview }),
        callsCount,
        durationMs,
      };
    }

    const decision = parseWatchdogDecision(result.value);
    const setEntries: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(result.storeWrites.set)) {
      setEntries[k] = toJsonValueSafe(v);
    }

    // Allow returning `{ state: { ... } }` as a convenience shorthand for persisting keys.
    if (
      typeof result.value === "object" &&
      result.value !== null &&
      !Array.isArray(result.value) &&
      Object.hasOwn(result.value, "state")
    ) {
      const returnedState = (result.value as Record<string, unknown>).state;
      if (
        typeof returnedState === "object" &&
        returnedState !== null &&
        !Array.isArray(returnedState)
      ) {
        for (const [k, v] of Object.entries(returnedState as Record<string, unknown>)) {
          if (v !== undefined) {
            setEntries[k] = toJsonValueSafe(v);
          }
        }
      }
    }

    return {
      ok: true,
      decision,
      storeUpdates: {
        set: setEntries,
        delete: result.storeWrites.delete,
      },
      ...(outputPreview === undefined ? {} : { outputPreview }),
      callsCount,
      durationMs,
    };
  } catch (error) {
    return {
      ok: false,
      error: truncateText(error instanceof Error ? error.message : String(error), 500),
      callsCount,
      durationMs: Math.max(0, options.now() - startedAt),
    };
  } finally {
    controller.abort();
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

async function executeNestedToolInTask(
  runtime: TaskRuntime<ScheduleRunnerInput, ScheduleRunnerCheckpoint, ScheduleRunnerResult, object>,
  parentCallId: string,
  key: string,
  name: string,
  args: JsonObject,
  context: Context,
): Promise<NestedToolExecutionResult> {
  const call: ToolCall = {
    type: "toolCall",
    id: `${parentCallId}/${key}`,
    name,
    arguments: args,
  };
  let childId: TaskId | undefined;
  await runtime.commit(async (tx) => {
    const member = await tx.doc(NestedCallDoc, runtime.taskId, key, null);
    const created = await tx.createTask(
      ToolTask,
      {
        kind: "nested",
        parent: runtime.taskId,
        parentCallId,
        key,
        call,
        progress: false,
      },
      {
        ownership: { kind: "task", taskId: runtime.taskId },
        abandonOnRestart: true,
      },
    );
    member.taskId = created;
    childId = created;
    return undefined;
  }, context);

  if (childId === undefined) {
    throw new Error(`Failed to start nested tool ${name}`);
  }

  const settled = await runtime.waitForTask(childId, context);
  const stored = (await runtime.snapshot(NestedCallDoc, runtime.taskId, key, context))?.result;
  if (stored !== undefined) {
    return copyJson(stored) as unknown as NestedToolExecutionResult;
  }
  const outcome = settled.state.outcome;
  const reason =
    outcome.status === "failed"
      ? outcome.error.message
      : outcome.status === "aborted"
        ? `Tool ${name} was aborted`
        : `Tool ${name} returned no result`;
  return {
    taskId: childId,
    isError: true,
    diagnostics: [{ severity: "error", message: reason }],
  };
}

function formatTriggerPrompt(options: {
  readonly record: ScheduleRecord;
  readonly runSeq: number;
  readonly message?: string;
  readonly data?: JsonValue;
}): string {
  const lines: string[] = [
    `[Scheduled Trigger #${options.runSeq} · ${options.record.name} (id: ${options.record.id})]`,
  ];
  const prompt = options.record.prompt?.trim();
  const hasPrompt = prompt !== undefined && prompt.length > 0;
  const hasMessage = options.message !== undefined && options.message.length > 0;

  if (hasPrompt) {
    lines.push("", prompt);
  }
  if (hasMessage) {
    lines.push("", hasPrompt ? `Watchdog message:\n${options.message}` : options.message);
  }
  if (options.data !== undefined) {
    const serialized = JSON.stringify(options.data, null, 2);
    if (serialized !== undefined) {
      lines.push(
        "",
        `Watchdog data:\n\`\`\`json\n${truncateText(serialized, MAX_WAKE_DATA_CHARS)}\n\`\`\``,
      );
    }
  }
  if (!hasPrompt && !hasMessage && options.data === undefined) {
    lines.push("", "Scheduled watchdog triggered.");
  }
  return lines.join("\n");
}

function formatNotificationText(options: {
  readonly record: ScheduleRecord;
  readonly message?: string;
  readonly data?: JsonValue;
}): string {
  const parts: string[] = [];
  const primary =
    options.message !== undefined && options.message.length > 0
      ? options.message
      : options.record.prompt?.trim();
  if (primary !== undefined && primary.length > 0) {
    parts.push(primary);
  }
  if (options.data !== undefined) {
    const serialized = JSON.stringify(options.data, null, 2);
    if (serialized !== undefined) {
      parts.push(`\`\`\`json\n${truncateText(serialized, MAX_WAKE_DATA_CHARS)}\n\`\`\``);
    }
  }
  if (parts.length === 0) {
    return options.record.name;
  }
  return parts.join("\n\n");
}

function formatNotificationModelText(options: {
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly level: ScheduleReportLevel;
  readonly message: string;
  readonly at: number;
}): string {
  const statusAttr = options.level === "error" ? ' status="error"' : "";
  const iso = new Date(options.at).toISOString();
  return `<scheduled_notification task=${JSON.stringify(options.scheduleName)} id=${JSON.stringify(options.scheduleId)} time=${JSON.stringify(iso)}${statusAttr}>\n${options.message}\n</scheduled_notification>`;
}

async function admitScheduleNotification(
  conv: ConversationHandle,
  tx: Tx,
  options: {
    readonly scheduleId: string;
    readonly scheduleName: string;
    readonly level: ScheduleReportLevel;
    readonly message: string;
    readonly runSeq?: number;
    readonly at: number;
    readonly requestId: string;
  },
): Promise<SubmissionId> {
  const trimmed = truncateText(options.message.trim(), MAX_REPORT_CHARS);
  const data: ScheduleReportEntryData = {
    scheduleId: options.scheduleId,
    scheduleName: options.scheduleName,
    level: options.level,
    message: trimmed,
    ...(options.runSeq === undefined ? {} : { runSeq: options.runSeq }),
    at: options.at,
  };
  const modelText = formatNotificationModelText({
    scheduleId: options.scheduleId,
    scheduleName: options.scheduleName,
    level: options.level,
    message: trimmed,
    at: options.at,
  });
  return conv.admit(tx, {
    type: "write",
    requestId: options.requestId,
    entry: {
      kind: SCHEDULE_REPORT_ENTRY_KIND,
      data: copyJson(data as unknown as JsonObject, { omitUndefinedProperties: true }),
      model: [
        {
          role: "user",
          content: [{ type: "text", text: modelText }],
          timestamp: options.at,
        },
      ],
    },
  });
}

async function admitScheduleWake(
  conv: ConversationHandle,
  tx: Tx,
  options: {
    readonly record: ScheduleRecord;
    readonly runSeq: number;
    readonly message?: string;
    readonly data?: JsonValue;
    readonly at: number;
    readonly requestId: string;
  },
): Promise<SubmissionId> {
  const wakeText = formatTriggerPrompt({
    record: options.record,
    runSeq: options.runSeq,
    ...(options.message === undefined ? {} : { message: options.message }),
    ...(options.data === undefined ? {} : { data: options.data }),
  });
  const triggerData: ScheduleTriggerEntryData = {
    scheduleId: options.record.id,
    scheduleName: options.record.name,
    runSeq: options.runSeq,
    at: options.at,
  };
  return conv.admit(tx, {
    type: "input",
    content: [{ type: "text", text: wakeText }],
    whenBusy: "followUp",
    requestId: options.requestId,
    entry: {
      kind: SCHEDULE_TRIGGER_ENTRY_KIND,
      data: copyJson(triggerData as unknown as JsonObject, { omitUndefinedProperties: true }),
    },
  });
}

function createScheduleRunnerTask(sandbox: CodemodeSandboxBase) {
  return defineTask<ScheduleRunnerInput, ScheduleRunnerCheckpoint, ScheduleRunnerResult, object>({
    name: SCHEDULE_TASK_NAME,
    version: 3,
    initial: () => ({ phase: "sleep", seq: 0 }),
    migrate: (input, checkpoint) => {
      const rawInput = (typeof input === "object" && input !== null ? input : {}) as {
        scheduleId?: unknown;
      };
      const rawCp = (typeof checkpoint === "object" && checkpoint !== null ? checkpoint : {}) as {
        seq?: unknown;
      };
      const seq = typeof rawCp.seq === "number" && Number.isFinite(rawCp.seq) ? rawCp.seq : 0;
      return {
        input: { scheduleId: typeof rawInput.scheduleId === "string" ? rawInput.scheduleId : "" },
        checkpoint: { phase: "sleep", seq },
      };
    },
    phases: {
      sleep: async (
        task: RunningTask<
          ScheduleRunnerInput,
          Extract<ScheduleRunnerCheckpoint, { phase: "sleep" }>,
          ScheduleRunnerResult
        >,
        runtime,
        context,
      ) => {
        const { scheduleId } = task.input;
        const { seq } = task.state.checkpoint;
        const wake = task.state.wake;

        let signalAction: "refresh" | "run_now" | "stop" | undefined;
        if (wake?.reason === "signal" && wake.signal === ScheduleControlSignal.name) {
          const delivered = await runtime.readSignal(ScheduleControlSignal, wake.key, context);
          if (delivered?.kind === "value") {
            signalAction = delivered.value.action;
          }
        }

        if (signalAction === "stop") {
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(ScheduleDoc, runtime.conversationId);
            const rec = doc.schedules[scheduleId];
            if (rec !== undefined && rec.taskId === runtime.taskId) {
              delete rec.wakeKey;
              delete rec.taskId;
            }
            return {
              status: "terminal",
              outcome: { status: "completed", result: { reason: "stopped" } },
            };
          }, context);
          return;
        }

        await runtime.commit(async (tx) => {
          const doc = await tx.doc(ScheduleDoc, runtime.conversationId);
          const rec = doc.schedules[scheduleId];
          if (rec === undefined) {
            return {
              status: "terminal",
              outcome: { status: "completed", result: { reason: "deleted" } },
            };
          }
          if (rec.taskId !== undefined && rec.taskId !== runtime.taskId) {
            return {
              status: "terminal",
              outcome: { status: "completed", result: { reason: "stopped" } },
            };
          }
          rec.taskId = runtime.taskId;

          const now = runtime.now();
          if (rec.status === "completed") {
            delete rec.wakeKey;
            delete rec.taskId;
            return {
              status: "terminal",
              outcome: { status: "completed", result: { reason: "completed" } },
            };
          }
          if (rec.expiresAt !== undefined && now >= rec.expiresAt) {
            rec.status = "completed";
            rec.updatedAt = now;
            delete rec.nextRunAt;
            delete rec.wakeKey;
            delete rec.taskId;
            return {
              status: "terminal",
              outcome: { status: "completed", result: { reason: "completed" } },
            };
          }

          if (rec.status === "paused" || rec.status === "tripped") {
            const nextSeq = seq + 1;
            const wakeKey = `w-${nextSeq}`;
            rec.wakeKey = wakeKey;
            return {
              status: "sleeping",
              checkpoint: { phase: "sleep", seq: nextSeq },
              signals: [ScheduleControlSignal.key(wakeKey)],
            };
          }

          const dueAt = rec.nextRunAt ?? now;
          if (signalAction === "run_now" || dueAt <= now) {
            delete rec.wakeKey;
            const runSeq = (rec.lastRunSeq ?? rec.checkCount) + 1;
            rec.lastRunSeq = runSeq;
            return {
              status: "running",
              checkpoint: { phase: "run", seq: seq + 1, runSeq },
            };
          }

          const nextSeq = seq + 1;
          const wakeKey = `w-${nextSeq}`;
          rec.wakeKey = wakeKey;
          return {
            status: "sleeping",
            checkpoint: { phase: "sleep", seq: nextSeq },
            until: dueAt,
            signals: [ScheduleControlSignal.key(wakeKey)],
          };
        }, context);
      },

      run: async (
        task: RunningTask<
          ScheduleRunnerInput,
          Extract<ScheduleRunnerCheckpoint, { phase: "run" }>,
          ScheduleRunnerResult
        >,
        runtime,
        context,
      ) => {
        const { scheduleId } = task.input;
        const { seq, runSeq } = task.state.checkpoint;
        const snapshot = await runtime.snapshot(ScheduleDoc, runtime.conversationId, context);
        const recSnapshot = snapshot?.schedules[scheduleId];

        if (recSnapshot === undefined) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: { status: "completed", result: { reason: "deleted" } },
            }),
            context,
          );
          return;
        }

        if (recSnapshot.status !== "active") {
          await runtime.commit(
            () => ({
              status: "running",
              checkpoint: { phase: "sleep", seq: seq + 1 },
            }),
            context,
          );
          return;
        }

        const nowAtStart = runtime.now();
        let watchdogOutcome: WatchdogExecutionOutcome | undefined;
        const usedNestedKeys: string[] = [];

        if (recSnapshot.script !== undefined && recSnapshot.script.trim().length > 0) {
          const agent = await runtime.agent(context);
          const attempt = task.restarts ?? 0;
          const parentCallId = `sched-${scheduleId}-${runSeq}-a${attempt}`;
          try {
            watchdogOutcome = await runWatchdogScript({
              sandbox,
              code: recSnapshot.script,
              agent,
              store: recSnapshot.store,
              scheduleInfo: {
                id: recSnapshot.id,
                name: recSnapshot.name,
                mode: recSnapshot.mode,
                delivery: resolveDelivery(recSnapshot.delivery),
                ...(recSnapshot.intervalMs === undefined
                  ? {}
                  : { intervalMs: recSnapshot.intervalMs }),
                checkCount: recSnapshot.checkCount,
                triggerCount: recSnapshot.triggerCount,
                ...(recSnapshot.lastCheckAt === undefined
                  ? {}
                  : { lastCheckAt: recSnapshot.lastCheckAt }),
                ...(recSnapshot.lastTriggerAt === undefined
                  ? {}
                  : { lastTriggerAt: recSnapshot.lastTriggerAt }),
                now: nowAtStart,
              },
              now: () => runtime.now(),
              signal: runtime.signal,
              callTool: async (tool, callId, args) => {
                const key = `r${runSeq}-a${attempt}-c${callId}`;
                usedNestedKeys.push(key);
                return executeNestedToolInTask(
                  runtime,
                  parentCallId,
                  key,
                  tool.name,
                  args,
                  context,
                );
              },
            });
          } finally {
            if (usedNestedKeys.length > 0) {
              await runtime
                .commit(async (tx) => {
                  for (const key of usedNestedKeys) {
                    await tx.retireDoc(NestedCallDoc, runtime.taskId, key);
                  }
                  return undefined;
                }, context)
                .catch(() => undefined);
            }
          }
        }

        const conv = await runtime.conversation(runtime.conversationId, context);

        await runtime.commit(async (tx) => {
          const doc = await tx.doc(ScheduleDoc, runtime.conversationId);
          const rec = doc.schedules[scheduleId];
          if (rec === undefined) {
            return {
              status: "terminal",
              outcome: { status: "completed", result: { reason: "deleted" } },
            };
          }
          if (rec.status !== "active") {
            return {
              status: "running",
              checkpoint: { phase: "sleep", seq: seq + 1 },
            };
          }

          const finishedAt = runtime.now();
          rec.checkCount += 1;
          rec.lastCheckAt = finishedAt;
          rec.updatedAt = finishedAt;

          if (watchdogOutcome !== undefined) {
            if (!watchdogOutcome.ok) {
              const errorText = watchdogOutcome.error ?? "Watchdog script failed";
              rec.consecutiveErrors += 1;
              rec.lastError = errorText;
              appendLog(rec, {
                at: finishedAt,
                durationMs: watchdogOutcome.durationMs,
                outcome: "error",
                summary: truncateText(errorText, MAX_LOG_SUMMARY_CHARS),
                runSeq,
              });

              const shouldTrip =
                rec.mode === "once" || rec.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS;
              if (shouldTrip) {
                rec.status = "tripped";
                delete rec.nextRunAt;
                if (conv !== undefined) {
                  await admitScheduleNotification(conv, tx, {
                    scheduleId: rec.id,
                    scheduleName: rec.name,
                    level: "error",
                    message: [
                      `Watchdog 连续失败 ${rec.consecutiveErrors} 次，任务已自动暂停。`,
                      "",
                      `错误信息：${errorText}`,
                    ].join("\n"),
                    runSeq,
                    at: finishedAt,
                    requestId: `schedule-err:${scheduleId}:${runSeq}`,
                  });
                }
              } else {
                const interval = Math.max(
                  MIN_SCHEDULE_INTERVAL_MS,
                  rec.intervalMs ?? MIN_SCHEDULE_INTERVAL_MS,
                );
                rec.nextRunAt = finishedAt + interval;
              }
              return {
                status: "running",
                checkpoint: { phase: "sleep", seq: seq + 1 },
              };
            }

            // Watchdog succeeded: reset error streak and persist store writes.
            rec.consecutiveErrors = 0;
            delete rec.lastError;
            if (watchdogOutcome.storeUpdates !== undefined) {
              for (const deletedKey of watchdogOutcome.storeUpdates.delete) {
                delete rec.store[deletedKey];
              }
              for (const [k, v] of Object.entries(watchdogOutcome.storeUpdates.set)) {
                rec.store[k] = v;
              }
            }

            const decision = watchdogOutcome.decision ?? { kind: "sleep" };
            if (decision.kind === "stop") {
              rec.status = "completed";
              delete rec.nextRunAt;
              delete rec.wakeKey;
              delete rec.taskId;
              appendLog(rec, {
                at: finishedAt,
                durationMs: watchdogOutcome.durationMs,
                outcome: "stop",
                ...(decision.reason === undefined
                  ? {}
                  : { summary: truncateText(decision.reason, MAX_LOG_SUMMARY_CHARS) }),
                runSeq,
              });
              return {
                status: "terminal",
                outcome: { status: "completed", result: { reason: "completed" } },
              };
            }

            if (decision.kind === "sleep") {
              const summary = decision.summary ?? watchdogOutcome.outputPreview;
              appendLog(rec, {
                at: finishedAt,
                durationMs: watchdogOutcome.durationMs,
                outcome: "sleep",
                ...(summary === undefined
                  ? {}
                  : { summary: truncateText(summary, MAX_LOG_SUMMARY_CHARS) }),
                runSeq,
              });
              if (rec.mode === "once") {
                rec.status = "completed";
                delete rec.nextRunAt;
                delete rec.wakeKey;
                delete rec.taskId;
                return {
                  status: "terminal",
                  outcome: { status: "completed", result: { reason: "completed" } },
                };
              }
              const nextDelay = Math.max(
                MIN_SCHEDULE_INTERVAL_MS,
                decision.nextDelayMs ?? rec.intervalMs ?? MIN_SCHEDULE_INTERVAL_MS,
              );
              rec.nextRunAt = finishedAt + nextDelay;
              return {
                status: "running",
                checkpoint: { phase: "sleep", seq: seq + 1 },
              };
            }
          }

          // Fire: either insert passive notification into context or wake the LLM in this conversation.
          const fireDecision =
            watchdogOutcome?.decision?.kind === "fire" ? watchdogOutcome.decision : undefined;
          const delivery: ScheduleDelivery =
            fireDecision?.delivery ?? resolveDelivery(rec.delivery);

          rec.triggerCount += 1;
          rec.lastTriggerAt = finishedAt;
          const logSummary = fireDecision?.message ?? watchdogOutcome?.outputPreview ?? rec.prompt;
          appendLog(rec, {
            at: finishedAt,
            durationMs: watchdogOutcome?.durationMs ?? 0,
            outcome: delivery === "notify" ? "notify" : "wake",
            ...(logSummary === undefined
              ? {}
              : { summary: truncateText(logSummary, MAX_LOG_SUMMARY_CHARS) }),
            runSeq,
          });

          if (conv !== undefined) {
            if (delivery === "notify") {
              const message = formatNotificationText({
                record: rec,
                ...(fireDecision?.message === undefined ? {} : { message: fireDecision.message }),
                ...(fireDecision?.data === undefined ? {} : { data: fireDecision.data }),
              });
              await admitScheduleNotification(conv, tx, {
                scheduleId: rec.id,
                scheduleName: rec.name,
                level: fireDecision?.level ?? "info",
                message,
                runSeq,
                at: finishedAt,
                requestId: `schedule-notify:${scheduleId}:${runSeq}`,
              });
            } else {
              await admitScheduleWake(conv, tx, {
                record: rec,
                runSeq,
                ...(fireDecision?.message === undefined ? {} : { message: fireDecision.message }),
                ...(fireDecision?.data === undefined ? {} : { data: fireDecision.data }),
                at: finishedAt,
                requestId: `schedule-wake:${scheduleId}:${runSeq}`,
              });
            }
          }

          const reachedMaxTriggers =
            rec.maxTriggers !== undefined && rec.triggerCount >= rec.maxTriggers;
          if (rec.mode === "once" || reachedMaxTriggers || fireDecision?.stop === true) {
            rec.status = "completed";
            delete rec.nextRunAt;
            delete rec.wakeKey;
            delete rec.taskId;
            return {
              status: "terminal",
              outcome: { status: "completed", result: { reason: "completed" } },
            };
          }

          if (rec.pauseOnTrigger || fireDecision?.pause === true) {
            rec.status = "paused";
            delete rec.nextRunAt;
          } else {
            const nextDelay = Math.max(
              MIN_SCHEDULE_INTERVAL_MS,
              fireDecision?.nextDelayMs ?? rec.intervalMs ?? MIN_SCHEDULE_INTERVAL_MS,
            );
            rec.nextRunAt = finishedAt + nextDelay;
          }

          return {
            status: "running",
            checkpoint: { phase: "sleep", seq: seq + 1 },
          };
        }, context);
      },
    },
    abort: async (task, runtime, context) => {
      const { scheduleId } = task.input;
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(ScheduleDoc, runtime.conversationId);
        const rec = doc.schedules[scheduleId];
        if (rec !== undefined && rec.taskId === runtime.taskId) {
          delete rec.wakeKey;
          delete rec.taskId;
        }
        return {
          status: "terminal",
          outcome: { status: "completed", result: { reason: "aborted" } },
        };
      }, context);
    },
  });
}

export type ScheduleRunnerTaskType = ReturnType<typeof createScheduleRunnerTask>;

export function createScheduleRuntimeExtension(sandbox: CodemodeSandboxBase): {
  readonly extension: Extension;
  readonly runnerTask: ScheduleRunnerTaskType;
} {
  const runnerTask = createScheduleRunnerTask(sandbox);
  const extension = defineExtension({
    name: SCHEDULE_RUNTIME_EXTENSION_NAME,
    tasks: [runnerTask],
  });
  return { extension, runnerTask };
}
