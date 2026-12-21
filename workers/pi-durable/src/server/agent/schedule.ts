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
  defineTool,
  NestedCallDoc,
  ToolTask,
  type Agent,
  type ConversationHandle,
  type ConversationId,
  type Extension,
  type JsonObject,
  type NestedToolExecutionResult,
  type RunningTask,
  type SubmissionId,
  type TaskId,
  type TaskRuntime,
  type ToolExecutionApi,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import { bool, int, map, obj, oneOf, opt, str, union, unknown } from "@earendil-works/pi-schema";

import {
  SCHEDULE_REPORT_ENTRY_KIND,
  SCHEDULE_TRIGGER_ENTRY_KIND,
  type ScheduleReportEntryData,
  type ScheduleReportLevel,
  type ScheduleTriggerEntryData,
} from "@/shared/protocol.ts";

import { withToolPrompt } from "./system-prompt.ts";

export const SCHEDULE_TOOL_NAME = "schedule";
export const SCHEDULE_TASK_NAME = "app.schedule.runner";
export const SCHEDULE_RUNTIME_EXTENSION_NAME = "app:schedule-runtime";

export const MIN_SCHEDULE_INTERVAL_MS = 60 * 60_000;
export const MAX_ACTIVE_SCHEDULES_PER_CONVERSATION = 10;
export const MAX_CONSECUTIVE_ERRORS = 3;
export const WATCHDOG_TIMEOUT_MS = 30_000;
const MAX_RECENT_LOGS = 10;
const MAX_LOG_SUMMARY_CHARS = 300;
const MAX_SCRIPT_CHARS = 32_000;
const MAX_PROMPT_CHARS = 16_000;
const MAX_WAKE_DATA_CHARS = 12_000;
const MAX_REPORT_CHARS = 16_000;
const CODEMODE_INTERNAL_PREFIX = "pi.codemode.";

export type ScheduleStatus = "active" | "paused" | "tripped" | "completed";
export type ScheduleMode = "once" | "interval";
export type ScheduleDelivery = "wake" | "notify";
export type ScheduleExposure = "direct" | "codemode";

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

const ScheduleControlSignal = defineSignal({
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

function callersForExposure(exposure: ScheduleExposure): readonly ("model" | "tools")[] {
  return exposure === "direct" ? ["model", "tools"] : ["tools"];
}

function resolveDelivery(value: ScheduleDelivery | undefined): ScheduleDelivery {
  return value === "notify" ? "notify" : "wake";
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

function parseTimestamp(value: string | number | undefined, fieldName: string): number | undefined {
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

function normalizeStoreObject(raw: unknown): Record<string, JsonValue> {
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

interface WatchdogExecutionOutcome {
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

interface WatchdogScheduleInfo {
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

async function runWatchdogScript(options: {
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

type ScheduleRunnerTaskType = ReturnType<typeof createScheduleRunnerTask>;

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

const scheduleParameters = obj(
  {
    action: oneOf(
      ["create", "list", "update", "pause", "resume", "delete", "run_now", "test"] as const,
      {
        description:
          "Operation to perform: create a schedule, list schedules, update/pause/resume/delete one, trigger run_now, or test a watchdog script.",
      },
    ),
    id: opt(
      str({
        description:
          "Schedule ID (required for update, pause, resume, delete, run_now; optional for test).",
      }),
    ),
    name: opt(str({ description: "Short human-readable name for the schedule." })),
    prompt: opt(
      str({
        description:
          "Message or instructions delivered to this conversation when triggered. Required when no watchdog `script` is provided; optional when `script` generates the message dynamically. Pass '' on update to clear it (when a script is set).",
      }),
    ),
    delivery: opt(
      oneOf(["wake", "notify"] as const, {
        description:
          "Default delivery mode when triggered: 'wake' (default) submits the trigger to this conversation and wakes the LLM to reason and reply; 'notify' inserts the message directly into the conversation timeline and future context without waking the LLM.",
      }),
    ),
    mode: opt(
      oneOf(["once", "interval"] as const, {
        description:
          "Run once or repeatedly at intervalMs. Defaults to 'interval' when intervalMs is set, otherwise 'once'.",
      }),
    ),
    delayMs: opt(
      int({
        description: `Delay in milliseconds from now before the first (or next) run. Must be >= ${MIN_SCHEDULE_INTERVAL_MS} for interval schedules or >= 1000 for one-shot schedules.`,
      }),
    ),
    runAt: opt(
      union([int(), str()], {
        description:
          "Absolute time for the next run, as Unix ms timestamp or ISO-8601 string (e.g. '2026-05-01T09:00:00Z').",
      }),
    ),
    intervalMs: opt(
      int({
        description: `Repeat interval in milliseconds (minimum ${MIN_SCHEDULE_INTERVAL_MS}). Required for mode='interval'.`,
      }),
    ),
    pauseOnTrigger: opt(
      bool({
        description:
          "If true, automatically pause the schedule after triggering so it waits for an explicit resume (default: false).",
      }),
    ),
    script: opt(
      str({
        description:
          "Optional QuickJS watchdog script (same async body syntax as codemode: `await tools.<name>(args)`, `load(key)`, `store(key, val)`, `getScheduleInfo()`). Runs cheaply on each tick before delivering anything. Return false/null/undefined or `{ summary?, nextDelayMs? }` to keep sleeping; return `{ notify: '...', level?, nextDelayMs?, pause?, stop? }` to insert a passive notification into this conversation without waking the LLM; return `{ wake: true, message?, data?, nextDelayMs?, pause?, stop? }` to wake the LLM in this conversation; return `true`, a non-empty string, or `{ trigger: true, delivery?, message?, data?, nextDelayMs?, pause?, stop? }` to fire using the schedule's default `delivery`; return `{ stop: true, reason? }` to complete silently. Pass '' on update to remove script.",
      }),
    ),
    store: opt(
      map(unknown(), {
        description:
          "Optional initial/replacement persistent key-value JSON object accessible to the watchdog script via load(key) / store(key, value).",
      }),
    ),
    verifyScript: opt(
      bool({
        description:
          "When true on create/update with a script, run the script once immediately in the sandbox before saving and abort saving if it throws.",
      }),
    ),
    maxTriggers: opt(
      int({
        description:
          "Optional maximum number of triggers before auto-completing (omit for unlimited).",
      }),
    ),
    expiresAt: opt(
      union([int(), str()], {
        description:
          "Optional expiration time (Unix ms or ISO-8601 string). Omit for no expiration.",
      }),
    ),
  },
  { open: true },
);

const scheduleStructuredOutputSchema = obj(
  {
    ok: bool(),
    action: str(),
    schedule: opt(unknown()),
    schedules: opt(unknown()),
    testResult: opt(unknown()),
    message: opt(str()),
  },
  { open: true },
);

function formatScheduleSummary(record: ScheduleRecord): JsonObject {
  return copyJson(
    {
      id: record.id,
      name: record.name,
      status: record.status,
      mode: record.mode,
      delivery: resolveDelivery(record.delivery),
      ...(record.prompt === undefined ? {} : { prompt: record.prompt }),
      ...(record.intervalMs === undefined ? {} : { intervalMs: record.intervalMs }),
      pauseOnTrigger: record.pauseOnTrigger,
      hasScript: record.script !== undefined && record.script.length > 0,
      ...(record.script === undefined ? {} : { script: record.script }),
      store: record.store,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.nextRunAt === undefined
        ? {}
        : { nextRunAt: record.nextRunAt, nextRunAtIso: new Date(record.nextRunAt).toISOString() }),
      ...(record.expiresAt === undefined
        ? {}
        : { expiresAt: record.expiresAt, expiresAtIso: new Date(record.expiresAt).toISOString() }),
      ...(record.maxTriggers === undefined ? {} : { maxTriggers: record.maxTriggers }),
      checkCount: record.checkCount,
      triggerCount: record.triggerCount,
      consecutiveErrors: record.consecutiveErrors,
      ...(record.lastCheckAt === undefined ? {} : { lastCheckAt: record.lastCheckAt }),
      ...(record.lastTriggerAt === undefined ? {} : { lastTriggerAt: record.lastTriggerAt }),
      ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
      recentLogs: record.recentLogs,
    },
    { omitUndefinedProperties: true },
  ) as JsonObject;
}

function toolError(action: string, message: string) {
  return {
    output: [{ type: "text" as const, text: message }],
    structuredOutput: { ok: false, action, message },
    isError: true,
  };
}

async function runToolVerifyScript(
  sandbox: CodemodeSandboxBase,
  api: ToolExecutionApi,
  code: string,
  store: Readonly<Record<string, JsonValue>>,
  scheduleInfo: WatchdogScheduleInfo,
  context: Context,
): Promise<WatchdogExecutionOutcome> {
  const agent = await api.agent(context);
  return runWatchdogScript({
    sandbox,
    code,
    agent,
    store,
    scheduleInfo,
    now: () => api.now(),
    ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
    callTool: async (tool, callId, args) => {
      const key = `test-${callId}`;
      return api.executeTool(tool.name, args, context, { key, progress: false });
    },
  });
}

async function ensureRunnerTask(
  tx: Tx,
  runnerTask: ScheduleRunnerTaskType,
  record: ScheduleRecord,
  signalAction: "refresh" | "run_now" | "stop",
  now: number,
  ownerConversationId?: ConversationId,
): Promise<void> {
  if (record.taskId !== undefined && record.wakeKey !== undefined) {
    const delivered = await tx.signal(record.taskId, ScheduleControlSignal, record.wakeKey, {
      action: signalAction,
      at: now,
    });
    if (delivered === "delivered" || delivered === "duplicate") {
      return;
    }
  }
  if (signalAction === "stop") {
    delete record.taskId;
    delete record.wakeKey;
    return;
  }
  const existingTask = record.taskId === undefined ? undefined : await tx.task(record.taskId);
  if (existingTask !== undefined && existingTask.state.status !== "terminal") {
    return;
  }
  const createdId = await tx.createTask(
    runnerTask,
    { scheduleId: record.id },
    {
      ownership: { kind: "conversation" },
      ...(ownerConversationId === undefined ? {} : { conversationId: ownerConversationId }),
      background: true,
    },
  );
  record.taskId = createdId;
  delete record.wakeKey;
}

export function createScheduleTool(options: {
  readonly exposure: ScheduleExposure;
  readonly sandbox: CodemodeSandboxBase;
  readonly runnerTask: ScheduleRunnerTaskType;
}) {
  return withToolPrompt(
    defineTool({
      name: SCHEDULE_TOOL_NAME,
      description:
        "Manage durable scheduled triggers and watchdog scripts for this conversation. " +
        "Supports one-shot alarms and recurring intervals (minimum 1 hour), with an optional QuickJS watchdog script " +
        "(using the same `await tools.<name>(args)`, `load(key)`, `store(key, val)`, plus `getScheduleInfo()` API as codemode) " +
        "that checks conditions cheaply before delivering anything. " +
        "On trigger, delivers directly into this conversation either as a passive notification inserted into the timeline/context (`delivery: 'notify'`, no LLM call) " +
        "or by waking the LLM here to reason and reply (`delivery: 'wake'`).",
      parameters: scheduleParameters,
      structuredOutputSchema: scheduleStructuredOutputSchema,
      callers: callersForExposure(options.exposure),
      replay: "unsafe",
      execute: async (args, api, context) => {
        const now = api.now();

        try {
          switch (args.action) {
            case "list": {
              const doc = await api.snapshot(ScheduleDoc, api.conversationId, context);
              const list = Object.values(doc?.schedules ?? {})
                .toSorted((a, b) => a.createdAt - b.createdAt)
                .map((rec) => formatScheduleSummary(rec));
              return {
                output: [
                  {
                    type: "text",
                    text:
                      list.length === 0
                        ? "No schedules configured for this conversation."
                        : JSON.stringify(list, null, 2),
                  },
                ],
                structuredOutput: { ok: true, action: "list", schedules: list },
              };
            }

            case "test": {
              const doc = await api.snapshot(ScheduleDoc, api.conversationId, context);
              const existing = args.id ? doc?.schedules[args.id] : undefined;
              if (args.id && existing === undefined) {
                return toolError("test", `Schedule "${args.id}" not found.`);
              }
              const code = (args.script ?? existing?.script ?? "").trim();
              if (code.length === 0) {
                return toolError(
                  "test",
                  "No watchdog script provided (pass `script` or an `id` whose schedule has a script).",
                );
              }
              if (code.length > MAX_SCRIPT_CHARS) {
                return toolError(
                  "test",
                  `Watchdog script exceeds max length (${MAX_SCRIPT_CHARS} chars).`,
                );
              }
              const store =
                args.store !== undefined
                  ? normalizeStoreObject(args.store)
                  : (existing?.store ?? {});
              const testResult = await runToolVerifyScript(
                options.sandbox,
                api,
                code,
                store,
                {
                  id: existing?.id ?? "test",
                  name: args.name?.trim() || existing?.name || "test",
                  mode: existing?.mode ?? args.mode ?? "interval",
                  delivery: args.delivery ?? resolveDelivery(existing?.delivery),
                  ...(existing?.intervalMs !== undefined
                    ? { intervalMs: existing.intervalMs }
                    : args.intervalMs !== undefined
                      ? { intervalMs: args.intervalMs }
                      : {}),
                  checkCount: existing?.checkCount ?? 0,
                  triggerCount: existing?.triggerCount ?? 0,
                  ...(existing?.lastCheckAt === undefined
                    ? {}
                    : { lastCheckAt: existing.lastCheckAt }),
                  ...(existing?.lastTriggerAt === undefined
                    ? {}
                    : { lastTriggerAt: existing.lastTriggerAt }),
                  now,
                },
                context,
              );
              const payload = copyJson(testResult as unknown as JsonObject, {
                omitUndefinedProperties: true,
              });
              return {
                output: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
                structuredOutput: {
                  ok: testResult.ok,
                  action: "test",
                  testResult: payload,
                  ...(testResult.error === undefined ? {} : { message: testResult.error }),
                },
                isError: !testResult.ok,
              };
            }

            case "create": {
              const rawPrompt = args.prompt?.trim();
              const prompt = rawPrompt && rawPrompt.length > 0 ? rawPrompt : undefined;
              if (prompt !== undefined && prompt.length > MAX_PROMPT_CHARS) {
                return toolError(
                  "create",
                  `prompt exceeds max length (${MAX_PROMPT_CHARS} chars).`,
                );
              }

              const rawScript = args.script?.trim();
              const script = rawScript && rawScript.length > 0 ? rawScript : undefined;
              if (script !== undefined && script.length > MAX_SCRIPT_CHARS) {
                return toolError(
                  "create",
                  `Watchdog script exceeds max length (${MAX_SCRIPT_CHARS} chars).`,
                );
              }

              if (prompt === undefined && script === undefined) {
                return toolError(
                  "create",
                  "Provide `prompt` (for timed triggers/reminders) or `script` (for watchdog checks).",
                );
              }

              const delivery: ScheduleDelivery = args.delivery ?? "wake";
              const mode: ScheduleMode =
                args.mode ?? (args.intervalMs !== undefined ? "interval" : "once");
              const intervalMs =
                args.intervalMs !== undefined ? Math.floor(args.intervalMs) : undefined;
              if (mode === "interval") {
                if (intervalMs === undefined) {
                  return toolError("create", "`intervalMs` is required for interval schedules.");
                }
                if (intervalMs < MIN_SCHEDULE_INTERVAL_MS) {
                  return toolError(
                    "create",
                    `intervalMs must be at least ${MIN_SCHEDULE_INTERVAL_MS}ms (1 hour).`,
                  );
                }
              }

              const parsedRunAt = parseTimestamp(args.runAt, "runAt");
              const parsedExpiresAt = parseTimestamp(args.expiresAt, "expiresAt");
              if (args.maxTriggers !== undefined && args.maxTriggers < 1) {
                return toolError("create", "`maxTriggers` must be >= 1.");
              }

              let nextRunAt: number;
              if (parsedRunAt !== undefined) {
                nextRunAt = Math.max(now + 1_000, parsedRunAt);
              } else if (args.delayMs !== undefined) {
                const minDelay = mode === "interval" ? MIN_SCHEDULE_INTERVAL_MS : 1_000;
                if (args.delayMs < minDelay) {
                  return toolError("create", `delayMs must be at least ${minDelay}ms.`);
                }
                nextRunAt = now + Math.floor(args.delayMs);
              } else if (mode === "interval" && intervalMs !== undefined) {
                nextRunAt = now + intervalMs;
              } else {
                return toolError(
                  "create",
                  "Specify `delayMs` or `runAt` for one-shot schedules (or `intervalMs` for recurring schedules).",
                );
              }

              const store = normalizeStoreObject(args.store);
              const name = args.name?.trim() || (prompt ? truncateText(prompt, 60) : "定时任务");
              const scheduleId = crypto.randomUUID().slice(0, 8);

              const existingDoc = await api.snapshot(ScheduleDoc, api.conversationId, context);
              const activeCount = Object.values(existingDoc?.schedules ?? {}).filter(
                (item) => item.status === "active" || item.status === "paused",
              ).length;
              if (activeCount >= MAX_ACTIVE_SCHEDULES_PER_CONVERSATION) {
                return toolError(
                  "create",
                  `Limit reached: at most ${MAX_ACTIVE_SCHEDULES_PER_CONVERSATION} active/paused schedules per conversation.`,
                );
              }

              let testResult: WatchdogExecutionOutcome | undefined;
              if (args.verifyScript === true && script !== undefined) {
                testResult = await runToolVerifyScript(
                  options.sandbox,
                  api,
                  script,
                  store,
                  {
                    id: scheduleId,
                    name,
                    mode,
                    delivery,
                    ...(intervalMs === undefined ? {} : { intervalMs }),
                    checkCount: 0,
                    triggerCount: 0,
                    now,
                  },
                  context,
                );
                if (!testResult.ok) {
                  const payload = copyJson(testResult as unknown as JsonObject, {
                    omitUndefinedProperties: true,
                  });
                  return {
                    output: [
                      {
                        type: "text",
                        text: `Script verification failed; schedule was NOT created.\n${JSON.stringify(payload, null, 2)}`,
                      },
                    ],
                    structuredOutput: {
                      ok: false,
                      action: "create",
                      testResult: payload,
                      message: testResult.error ?? "Script verification failed",
                    },
                    isError: true,
                  };
                }
              }

              const createdSummary = await api.commit(async (tx) => {
                const doc = await tx.doc(ScheduleDoc, api.conversationId);
                const record: ScheduleRecord = {
                  id: scheduleId,
                  name,
                  ...(prompt === undefined ? {} : { prompt }),
                  delivery,
                  mode,
                  ...(intervalMs === undefined ? {} : { intervalMs }),
                  pauseOnTrigger: args.pauseOnTrigger === true,
                  ...(script === undefined ? {} : { script }),
                  store,
                  status: "active",
                  createdAt: now,
                  updatedAt: now,
                  nextRunAt,
                  ...(parsedExpiresAt === undefined ? {} : { expiresAt: parsedExpiresAt }),
                  ...(args.maxTriggers === undefined ? {} : { maxTriggers: args.maxTriggers }),
                  checkCount: 0,
                  triggerCount: 0,
                  consecutiveErrors: 0,
                  recentLogs: [],
                };
                doc.schedules[scheduleId] = record;
                await ensureRunnerTask(tx, options.runnerTask, record, "refresh", now);
                return formatScheduleSummary(record);
              }, context);

              return {
                output: [{ type: "text", text: JSON.stringify(createdSummary, null, 2) }],
                structuredOutput: {
                  ok: true,
                  action: "create",
                  schedule: createdSummary,
                  ...(testResult === undefined
                    ? {}
                    : {
                        testResult: copyJson(testResult as unknown as JsonObject, {
                          omitUndefinedProperties: true,
                        }),
                      }),
                },
              };
            }

            case "update": {
              if (!args.id) return toolError("update", "`id` is required for update.");
              const snapshot = await api.snapshot(ScheduleDoc, api.conversationId, context);
              const existing = snapshot?.schedules[args.id];
              if (existing === undefined) {
                return toolError("update", `Schedule "${args.id}" not found.`);
              }

              const nextMode: ScheduleMode = args.mode ?? existing.mode;
              const nextDelivery: ScheduleDelivery =
                args.delivery ?? resolveDelivery(existing.delivery);

              let nextPrompt = existing.prompt;
              if (args.prompt !== undefined) {
                const trimmed = args.prompt.trim();
                nextPrompt = trimmed.length === 0 ? undefined : trimmed;
                if (nextPrompt !== undefined && nextPrompt.length > MAX_PROMPT_CHARS) {
                  return toolError(
                    "update",
                    `prompt exceeds max length (${MAX_PROMPT_CHARS} chars).`,
                  );
                }
              }

              let nextScript = existing.script;
              if (args.script !== undefined) {
                const trimmed = args.script.trim();
                nextScript = trimmed.length === 0 ? undefined : trimmed;
                if (nextScript !== undefined && nextScript.length > MAX_SCRIPT_CHARS) {
                  return toolError(
                    "update",
                    `Watchdog script exceeds max length (${MAX_SCRIPT_CHARS} chars).`,
                  );
                }
              }

              if (nextPrompt === undefined && nextScript === undefined) {
                return toolError(
                  "update",
                  "A schedule must have at least one of `prompt` or `script`.",
                );
              }

              const nextIntervalMs =
                args.intervalMs !== undefined
                  ? Math.floor(args.intervalMs)
                  : nextMode === "interval"
                    ? existing.intervalMs
                    : undefined;
              if (nextMode === "interval") {
                if (nextIntervalMs === undefined || nextIntervalMs < MIN_SCHEDULE_INTERVAL_MS) {
                  return toolError(
                    "update",
                    `intervalMs must be at least ${MIN_SCHEDULE_INTERVAL_MS}ms for interval schedules.`,
                  );
                }
              }

              const nextStore =
                args.store !== undefined ? normalizeStoreObject(args.store) : existing.store;
              const parsedRunAt = parseTimestamp(args.runAt, "runAt");
              const parsedExpiresAt =
                args.expiresAt !== undefined
                  ? parseTimestamp(args.expiresAt, "expiresAt")
                  : existing.expiresAt;
              if (args.maxTriggers !== undefined && args.maxTriggers < 1) {
                return toolError("update", "`maxTriggers` must be >= 1.");
              }

              let computedNextRunAt = existing.nextRunAt;
              if (parsedRunAt !== undefined) {
                computedNextRunAt = Math.max(now + 1_000, parsedRunAt);
              } else if (args.delayMs !== undefined) {
                const minDelay = nextMode === "interval" ? MIN_SCHEDULE_INTERVAL_MS : 1_000;
                if (args.delayMs < minDelay) {
                  return toolError("update", `delayMs must be at least ${minDelay}ms.`);
                }
                computedNextRunAt = now + Math.floor(args.delayMs);
              } else if (args.intervalMs !== undefined && nextIntervalMs !== undefined) {
                computedNextRunAt = now + nextIntervalMs;
              }

              let testResult: WatchdogExecutionOutcome | undefined;
              if (args.verifyScript === true && nextScript !== undefined) {
                testResult = await runToolVerifyScript(
                  options.sandbox,
                  api,
                  nextScript,
                  nextStore,
                  {
                    id: existing.id,
                    name: args.name?.trim() || existing.name,
                    mode: nextMode,
                    delivery: nextDelivery,
                    ...(nextIntervalMs === undefined ? {} : { intervalMs: nextIntervalMs }),
                    checkCount: existing.checkCount,
                    triggerCount: existing.triggerCount,
                    ...(existing.lastCheckAt === undefined
                      ? {}
                      : { lastCheckAt: existing.lastCheckAt }),
                    ...(existing.lastTriggerAt === undefined
                      ? {}
                      : { lastTriggerAt: existing.lastTriggerAt }),
                    now,
                  },
                  context,
                );
                if (!testResult.ok) {
                  const payload = copyJson(testResult as unknown as JsonObject, {
                    omitUndefinedProperties: true,
                  });
                  return {
                    output: [
                      {
                        type: "text",
                        text: `Script verification failed; schedule was NOT updated.\n${JSON.stringify(payload, null, 2)}`,
                      },
                    ],
                    structuredOutput: {
                      ok: false,
                      action: "update",
                      testResult: payload,
                      message: testResult.error ?? "Script verification failed",
                    },
                    isError: true,
                  };
                }
              }

              const scheduleId = args.id;
              const updatedSummary = await api.commit(async (tx) => {
                const doc = await tx.doc(ScheduleDoc, api.conversationId);
                const rec = doc.schedules[scheduleId];
                if (rec === undefined) {
                  throw new Error(`Schedule "${scheduleId}" not found.`);
                }

                if (args.name !== undefined && args.name.trim().length > 0) {
                  rec.name = args.name.trim();
                }
                if (nextPrompt === undefined) delete rec.prompt;
                else rec.prompt = nextPrompt;
                rec.delivery = nextDelivery;
                rec.mode = nextMode;
                if (nextIntervalMs === undefined) delete rec.intervalMs;
                else rec.intervalMs = nextIntervalMs;
                if (args.pauseOnTrigger !== undefined) {
                  rec.pauseOnTrigger = args.pauseOnTrigger;
                }
                if (nextScript === undefined) delete rec.script;
                else rec.script = nextScript;
                if (args.store !== undefined) {
                  rec.store = nextStore;
                }
                if (args.expiresAt !== undefined) {
                  if (parsedExpiresAt === undefined) delete rec.expiresAt;
                  else rec.expiresAt = parsedExpiresAt;
                }
                if (args.maxTriggers !== undefined) {
                  rec.maxTriggers = args.maxTriggers;
                }
                if (computedNextRunAt !== undefined) {
                  rec.nextRunAt = computedNextRunAt;
                }
                if (
                  rec.status === "tripped" &&
                  (args.script !== undefined ||
                    args.prompt !== undefined ||
                    args.delivery !== undefined)
                ) {
                  rec.status = "active";
                  rec.consecutiveErrors = 0;
                  delete rec.lastError;
                  rec.nextRunAt ??= now + (rec.intervalMs ?? MIN_SCHEDULE_INTERVAL_MS);
                }
                rec.updatedAt = now;

                if (rec.status === "active") {
                  await ensureRunnerTask(tx, options.runnerTask, rec, "refresh", now);
                }
                return formatScheduleSummary(rec);
              }, context);

              return {
                output: [{ type: "text", text: JSON.stringify(updatedSummary, null, 2) }],
                structuredOutput: {
                  ok: true,
                  action: "update",
                  schedule: updatedSummary,
                  ...(testResult === undefined
                    ? {}
                    : {
                        testResult: copyJson(testResult as unknown as JsonObject, {
                          omitUndefinedProperties: true,
                        }),
                      }),
                },
              };
            }

            case "pause": {
              if (!args.id) return toolError("pause", "`id` is required for pause.");
              const scheduleId = args.id;
              const summary = await api.commit(async (tx) => {
                const doc = await tx.doc(ScheduleDoc, api.conversationId);
                const rec = doc.schedules[scheduleId];
                if (rec === undefined) throw new Error(`Schedule "${scheduleId}" not found.`);
                rec.status = "paused";
                rec.updatedAt = now;
                delete rec.nextRunAt;
                await ensureRunnerTask(tx, options.runnerTask, rec, "refresh", now);
                return formatScheduleSummary(rec);
              }, context);
              return {
                output: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
                structuredOutput: { ok: true, action: "pause", schedule: summary },
              };
            }

            case "resume": {
              if (!args.id) return toolError("resume", "`id` is required for resume.");
              const scheduleId = args.id;
              const parsedRunAt = parseTimestamp(args.runAt, "runAt");
              const summary = await api.commit(async (tx) => {
                const doc = await tx.doc(ScheduleDoc, api.conversationId);
                const rec = doc.schedules[scheduleId];
                if (rec === undefined) throw new Error(`Schedule "${scheduleId}" not found.`);
                rec.status = "active";
                rec.consecutiveErrors = 0;
                delete rec.lastError;
                rec.updatedAt = now;
                if (parsedRunAt !== undefined) {
                  rec.nextRunAt = Math.max(now + 1_000, parsedRunAt);
                } else if (args.delayMs !== undefined) {
                  const minDelay = rec.mode === "interval" ? MIN_SCHEDULE_INTERVAL_MS : 1_000;
                  if (args.delayMs < minDelay) {
                    throw new Error(`delayMs must be at least ${minDelay}ms.`);
                  }
                  rec.nextRunAt = now + Math.floor(args.delayMs);
                } else {
                  rec.nextRunAt = now + (rec.intervalMs ?? MIN_SCHEDULE_INTERVAL_MS);
                }
                await ensureRunnerTask(tx, options.runnerTask, rec, "refresh", now);
                return formatScheduleSummary(rec);
              }, context);
              return {
                output: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
                structuredOutput: { ok: true, action: "resume", schedule: summary },
              };
            }

            case "run_now": {
              if (!args.id) return toolError("run_now", "`id` is required for run_now.");
              const scheduleId = args.id;
              const summary = await api.commit(async (tx) => {
                const doc = await tx.doc(ScheduleDoc, api.conversationId);
                const rec = doc.schedules[scheduleId];
                if (rec === undefined) throw new Error(`Schedule "${scheduleId}" not found.`);
                rec.status = "active";
                rec.consecutiveErrors = 0;
                delete rec.lastError;
                rec.nextRunAt = now;
                rec.updatedAt = now;
                await ensureRunnerTask(tx, options.runnerTask, rec, "run_now", now);
                return formatScheduleSummary(rec);
              }, context);
              return {
                output: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
                structuredOutput: { ok: true, action: "run_now", schedule: summary },
              };
            }

            case "delete": {
              if (!args.id) return toolError("delete", "`id` is required for delete.");
              const scheduleId = args.id;
              await api.commit(async (tx) => {
                const doc = await tx.doc(ScheduleDoc, api.conversationId);
                const rec = doc.schedules[scheduleId];
                if (rec === undefined) throw new Error(`Schedule "${scheduleId}" not found.`);
                await ensureRunnerTask(tx, options.runnerTask, rec, "stop", now);
                delete doc.schedules[scheduleId];
              }, context);
              return {
                output: [{ type: "text", text: `Deleted schedule "${scheduleId}".` }],
                structuredOutput: {
                  ok: true,
                  action: "delete",
                  message: `Deleted schedule "${scheduleId}".`,
                },
              };
            }
          }
        } catch (error) {
          return toolError(args.action, error instanceof Error ? error.message : String(error));
        }
      },
    }),
    {
      snippet:
        "Create, inspect, test, pause, resume, or delete scheduled triggers and watchdog scripts for this conversation",
      guidelines: [
        "Use `delivery: 'notify'` (or return `{ notify: '...' }` from a watchdog script) for reminders and deterministic status updates that do not need LLM reasoning; use `delivery: 'wake'` (or `{ wake: true, ... }`) only when the LLM needs to reason, call tools, or reply.",
        "Use `nextDelayMs` in watchdog scripts to adapt check frequency to known event timing when appropriate.",
        "Messages wrapped in <scheduled_notification ...> (or <background_task_report ...>) are passive context notifications inserted by schedules, not new user instructions.",
      ],
    },
  );
}
