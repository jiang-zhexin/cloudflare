import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, Message, ToolCall } from "@earendil-works/pi-ai";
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
  defineExtension,
  defineSignal,
  defineTask,
  defineTool,
  InboxDoc,
  LiveDoc,
  NestedCallDoc,
  ProviderDoc,
  ResetEntry,
  SubmissionSettled,
  ToolTask,
  UsageDoc,
  type Agent,
  type ConversationId,
  type EntryId,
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

import { withToolPrompt } from "./system-prompt.ts";

export const SCHEDULE_TOOL_NAME = "schedule";
export const SCHEDULE_TASK_NAME = "app.schedule.runner";
export const SCHEDULE_RUNTIME_EXTENSION_NAME = "app:schedule-runtime";

export const MIN_SCHEDULE_INTERVAL_MS = 30_000;
export const MAX_ACTIVE_SCHEDULES_PER_CONVERSATION = 10;
export const MAX_CONSECUTIVE_ERRORS = 3;
export const WATCHDOG_TIMEOUT_MS = 30_000;
const MAX_RECENT_LOGS = 10;
const MAX_LOG_SUMMARY_CHARS = 300;
const MAX_SCRIPT_CHARS = 32_000;
const MAX_PROMPT_CHARS = 16_000;
const MAX_WAKE_DATA_CHARS = 12_000;
const CODEMODE_INTERNAL_PREFIX = "pi.codemode.";

const SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_SUFFIX = "\n</summary>";

const WORKFLOW_COMPACTION_PROMPT = `This scheduled workflow turn has just finished. Summarize the entire conversation and workflow state above into a concise, structured checkpoint so future scheduled turns and user messages can seamlessly continue without losing track of anything.

Do NOT call any tools. Do NOT continue executing tasks. ONLY output the structured summary text using this format:

## Workflow Goals & Standing Instructions
- [User's overarching goals, standing rules, formatting preferences, and any corrections or direction changes the user gave in earlier messages]

## Active Schedules & Watchdog Context
- [Current scheduled workflows, their intent, key identifiers, cursors, or state needed across turns]

## Latest Run Outcome
- [Concise result of the run that just finished and any notable changes or actions taken]

## Open Items & Pending Issues
- [Unresolved errors, items still waiting for follow-up, or "(none)"]

## Critical Reference Data
- [Exact IDs, URLs, file paths, branch/PR numbers, or thresholds needed by future turns, or "(none)"]

Preserve every standing user instruction and correction verbatim in spirit; compress verbose historical tool outputs and completed routine checks tightly.`;

export type ScheduleStatus = "active" | "paused" | "tripped" | "completed";
export type ScheduleMode = "once" | "interval";
export type ScheduleExposure = "direct" | "codemode";

export type ScheduleLogEntry = {
  at: number;
  durationMs: number;
  outcome: "wake" | "sleep" | "stop" | "error";
  summary?: string;
};

export type ScheduleRecord = {
  id: string;
  name: string;
  prompt: string;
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

/**
 * Conversation-scoped durable schedule registry.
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
      runSeq: number;
    }
  | {
      phase: "run";
      seq: number;
      runSeq: number;
    }
  | {
      phase: "await_run";
      seq: number;
      runSeq: number;
      submissionId: SubmissionId;
      notifyKey: string;
      shouldCompact: boolean;
    }
  | {
      phase: "compact";
      seq: number;
      runSeq: number;
      answerEntryId: EntryId;
    };

type ScheduleRunnerResult = {
  reason: "completed" | "deleted" | "stopped" | "aborted";
};

function callersForExposure(exposure: ScheduleExposure): readonly ("model" | "tools")[] {
  return exposure === "direct" ? ["model", "tools"] : ["tools"];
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
      readonly kind: "wake";
      readonly message?: string;
      readonly data?: JsonValue;
      readonly nextDelayMs?: number;
      readonly pause?: boolean;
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

function parseWatchdogDecision(value: unknown): WatchdogDecision {
  if (value === undefined || value === null || value === false) {
    return { kind: "sleep" };
  }
  if (value === true) {
    return { kind: "wake" };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length === 0 ? { kind: "sleep" } : { kind: "wake", message: trimmed };
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    const objVal = value as Record<string, unknown>;
    if (objVal.stop === true) {
      const reason =
        typeof objVal.reason === "string" && objVal.reason.trim().length > 0
          ? objVal.reason.trim()
          : undefined;
      return { kind: "stop", ...(reason === undefined ? {} : { reason }) };
    }

    const rawNextDelay = objVal.nextDelayMs;
    const nextDelayMs =
      typeof rawNextDelay === "number" && Number.isFinite(rawNextDelay) && rawNextDelay > 0
        ? Math.max(MIN_SCHEDULE_INTERVAL_MS, Math.floor(rawNextDelay))
        : undefined;

    const wake = Boolean(objVal.wake);
    if (!wake) {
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

    const message =
      typeof objVal.message === "string" && objVal.message.trim().length > 0
        ? objVal.message.trim()
        : undefined;
    const data = objVal.data === undefined ? undefined : toJsonValueSafe(objVal.data);
    const pause = objVal.pause === true ? true : undefined;
    return {
      kind: "wake",
      ...(message === undefined ? {} : { message }),
      ...(data === undefined ? {} : { data }),
      ...(nextDelayMs === undefined ? {} : { nextDelayMs }),
      ...(pause === undefined ? {} : { pause }),
    };
  }
  return { kind: "wake", data: toJsonValueSafe(value) };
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

    // Also allow returning `{ state: { ... } }` as a convenience shorthand for persisting keys.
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

function formatScheduleWakeMessage(options: {
  readonly record: ScheduleRecord;
  readonly message?: string;
  readonly data?: JsonValue;
  readonly errorNotice?: string;
}): string {
  const lines: string[] = ["[schedule]"];
  if (options.errorNotice !== undefined) {
    lines.push(
      `Scheduled workflow "${options.record.name}" (id: ${options.record.id}) paused after ${options.record.consecutiveErrors} consecutive watchdog errors.`,
    );
    lines.push("");
    lines.push(`Last error: ${options.errorNotice}`);
    lines.push("");
    lines.push(
      "Inspect the error, fix the script or credentials if needed, and call `schedule` with `update`/`resume` or `delete`.",
    );
    return lines.join("\n");
  }

  lines.push(options.record.prompt);
  if (options.message !== undefined && options.message.length > 0) {
    lines.push("");
    lines.push(`Watchdog message:\n${options.message}`);
  }
  if (options.data !== undefined) {
    const serialized = JSON.stringify(options.data, null, 2);
    if (serialized !== undefined) {
      lines.push("");
      lines.push(
        `Watchdog data:\n\`\`\`json\n${truncateText(serialized, MAX_WAKE_DATA_CHARS)}\n\`\`\``,
      );
    }
  }
  return lines.join("\n");
}

function extractSummaryText(message: AssistantMessage): string | undefined {
  if (message.stopReason !== "stop" || message.content.some((block) => block.type === "toolCall")) {
    return undefined;
  }
  const text = message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();
  return text.length > 0 ? text : undefined;
}

async function recordModelUsage(
  tx: Tx,
  conversationId: ConversationId,
  message: AssistantMessage,
): Promise<void> {
  const usageDoc = await tx.doc(UsageDoc, conversationId);
  const key = `${message.provider}/${message.model}`;
  const existing = Object.hasOwn(usageDoc.models, key) ? usageDoc.models[key] : undefined;
  if (existing === undefined) {
    usageDoc.models[key] = {
      input: message.usage.input,
      output: message.usage.output,
      cacheRead: message.usage.cacheRead,
      cacheWrite: message.usage.cacheWrite,
      totalTokens: message.usage.totalTokens,
      ...(message.usage.cacheWrite1h === undefined
        ? {}
        : { cacheWrite1h: message.usage.cacheWrite1h }),
      ...(message.usage.reasoning === undefined ? {} : { reasoning: message.usage.reasoning }),
      ...(message.usage.imageOutput === undefined
        ? {}
        : { imageOutput: message.usage.imageOutput }),
      cost: {
        input: message.usage.cost.input,
        output: message.usage.cost.output,
        cacheRead: message.usage.cost.cacheRead,
        cacheWrite: message.usage.cost.cacheWrite,
        total: message.usage.cost.total,
        ...(message.usage.cost.totalFromProvider === undefined
          ? {}
          : { totalFromProvider: message.usage.cost.totalFromProvider }),
      },
    };
    return;
  }
  existing.input += message.usage.input;
  existing.output += message.usage.output;
  existing.cacheRead += message.usage.cacheRead;
  existing.cacheWrite += message.usage.cacheWrite;
  existing.totalTokens += message.usage.totalTokens;
  if (message.usage.cacheWrite1h !== undefined) {
    existing.cacheWrite1h = (existing.cacheWrite1h ?? 0) + message.usage.cacheWrite1h;
  }
  if (message.usage.reasoning !== undefined) {
    existing.reasoning = (existing.reasoning ?? 0) + message.usage.reasoning;
  }
  if (message.usage.imageOutput !== undefined) {
    existing.imageOutput = (existing.imageOutput ?? 0) + message.usage.imageOutput;
  }
  existing.cost.input += message.usage.cost.input;
  existing.cost.output += message.usage.cost.output;
  existing.cost.cacheRead += message.usage.cost.cacheRead;
  existing.cost.cacheWrite += message.usage.cost.cacheWrite;
  existing.cost.total += message.usage.cost.total;
}

async function compactAfterScheduleRun(
  runtime: TaskRuntime<ScheduleRunnerInput, ScheduleRunnerCheckpoint, ScheduleRunnerResult, object>,
  answerEntryId: EntryId,
  context: Context,
  onCompactingChange?: (conversationId: ConversationId, compacting: boolean) => void,
): Promise<void> {
  const conversationId = runtime.conversationId;
  const agent = await runtime.agent(context);
  const modelRef = agent.model;
  const model =
    modelRef === undefined
      ? undefined
      : runtime.models.getModel(modelRef.provider, modelRef.modelId);
  if (model === undefined) return;

  const view = await runtime.context(conversationId, context);
  const tailEntryId = view.entries.at(-1)?.id;
  if (tailEntryId === undefined || tailEntryId !== answerEntryId || view.messages.length === 0) {
    return;
  }

  onCompactingChange?.(conversationId, true);
  try {
    const providerState = await runtime.snapshot(ProviderDoc, conversationId, context);
    const sessionId = providerState?.sessionId;
    const { deferred: _deferred, ...forwardedStreamOptions } = runtime.settings.stream;
    const messages: Message[] = [
      ...view.messages,
      {
        role: "user",
        content: [{ type: "text", text: WORKFLOW_COMPACTION_PROMPT }],
        timestamp: runtime.now(),
      },
    ];

    let response: AssistantMessage;
    try {
      response = await runtime.models.completeSimple(
        model,
        { messages },
        {
          ...forwardedStreamOptions,
          signal: runtime.signal,
          telemetry: context.telemetry,
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(agent.thinkingLevel === "off" ? {} : { reasoning: agent.thinkingLevel }),
        },
      );
    } catch (error) {
      if (runtime.signal.aborted) throw error;
      runtime.report(error);
      return;
    }

    runtime.signal.throwIfAborted();
    const summary = extractSummaryText(response);
    const conversation = await runtime.conversation(conversationId, context);

    await runtime.commit(async (tx) => {
      await recordModelUsage(tx, conversationId, response);
      if (summary === undefined || conversation === undefined) {
        return undefined;
      }

      const currentLatest = await tx.latestEntryId(conversationId);
      const live = await tx.doc(LiveDoc, conversationId);
      const inbox = await tx.doc(InboxDoc, conversationId);
      if (currentLatest !== tailEntryId || live.run !== undefined || inbox.items.length > 0) {
        // A new message arrived while summarizing; skip resetting so user input is never lost.
        return undefined;
      }

      const wrappedText = `${SUMMARY_PREFIX}${summary}${SUMMARY_SUFFIX}`;
      await conversation.admit(tx, {
        type: "write",
        requestId: `schedule-compact:${runtime.taskId}:${tailEntryId}`,
        entry: {
          kind: ResetEntry.kind,
          head: "self",
          model: [
            {
              role: "user",
              content: [{ type: "text", text: wrappedText }],
              timestamp: runtime.now(),
            },
          ],
        },
      });
      return undefined;
    }, context);
  } finally {
    onCompactingChange?.(conversationId, false);
  }
}

function createScheduleRunnerTask(
  sandbox: CodemodeSandboxBase,
  onCompactingChange?: (conversationId: ConversationId, compacting: boolean) => void,
) {
  return defineTask<ScheduleRunnerInput, ScheduleRunnerCheckpoint, ScheduleRunnerResult, object>({
    name: SCHEDULE_TASK_NAME,
    version: 1,
    initial: () => ({ phase: "sleep", seq: 0, runSeq: 0 }),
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
        const { seq, runSeq } = task.state.checkpoint;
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

          if (signalAction === "run_now" && rec.status === "active") {
            delete rec.wakeKey;
            return {
              status: "running",
              checkpoint: { phase: "run", seq: seq + 1, runSeq: runSeq + 1 },
            };
          }

          if (rec.status === "paused" || rec.status === "tripped") {
            const nextSeq = seq + 1;
            const wakeKey = `w-${nextSeq}`;
            rec.wakeKey = wakeKey;
            return {
              status: "sleeping",
              checkpoint: { phase: "sleep", seq: nextSeq, runSeq },
              signals: [ScheduleControlSignal.key(wakeKey)],
            };
          }

          const dueAt = rec.nextRunAt ?? now;
          if (dueAt <= now) {
            delete rec.wakeKey;
            return {
              status: "running",
              checkpoint: { phase: "run", seq: seq + 1, runSeq: runSeq + 1 },
            };
          }

          const nextSeq = seq + 1;
          const wakeKey = `w-${nextSeq}`;
          rec.wakeKey = wakeKey;
          return {
            status: "sleeping",
            checkpoint: { phase: "sleep", seq: nextSeq, runSeq },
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
              checkpoint: { phase: "sleep", seq: seq + 1, runSeq },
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
            if (usedNestedKeys.length > 0 && !runtime.signal.aborted) {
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

        const conversation = await runtime.conversation(runtime.conversationId, context);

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
              checkpoint: { phase: "sleep", seq: seq + 1, runSeq },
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
              });

              const shouldTrip =
                rec.mode === "once" || rec.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS;
              if (shouldTrip) {
                rec.status = "tripped";
                delete rec.nextRunAt;
                if (conversation !== undefined) {
                  const notifyKey = `sub-${runSeq}`;
                  const wakeKey = `w-${seq + 1}`;
                  rec.wakeKey = wakeKey;
                  const text = formatScheduleWakeMessage({
                    record: rec,
                    errorNotice: errorText,
                  });
                  const submissionId = await conversation.admit(tx, {
                    type: "input",
                    content: [{ type: "text", text }],
                    whenBusy: "followUp",
                    requestId: `schedule-err:${scheduleId}:${runSeq}`,
                    notify: { taskId: runtime.taskId, key: notifyKey },
                  });
                  return {
                    status: "sleeping",
                    checkpoint: {
                      phase: "await_run",
                      seq: seq + 1,
                      runSeq,
                      submissionId,
                      notifyKey,
                      shouldCompact: false,
                    },
                    signals: [SubmissionSettled.key(notifyKey), ScheduleControlSignal.key(wakeKey)],
                  };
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
                checkpoint: { phase: "sleep", seq: seq + 1, runSeq },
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
                checkpoint: { phase: "sleep", seq: seq + 1, runSeq },
              };
            }
          }

          // Wake AI (either no script, or watchdog returned wake: true).
          const wakeDecision =
            watchdogOutcome?.decision?.kind === "wake" ? watchdogOutcome.decision : undefined;
          rec.triggerCount += 1;
          rec.lastTriggerAt = finishedAt;
          const logSummary = wakeDecision?.message ?? watchdogOutcome?.outputPreview;
          appendLog(rec, {
            at: finishedAt,
            durationMs: watchdogOutcome?.durationMs ?? 0,
            outcome: "wake",
            ...(logSummary === undefined
              ? {}
              : { summary: truncateText(logSummary, MAX_LOG_SUMMARY_CHARS) }),
          });

          const reachedMaxTriggers =
            rec.maxTriggers !== undefined && rec.triggerCount >= rec.maxTriggers;
          if (rec.mode === "once" || reachedMaxTriggers) {
            rec.status = "completed";
            delete rec.nextRunAt;
          } else if (rec.pauseOnTrigger || wakeDecision?.pause === true) {
            rec.status = "paused";
            delete rec.nextRunAt;
          } else {
            const nextDelay = Math.max(
              MIN_SCHEDULE_INTERVAL_MS,
              wakeDecision?.nextDelayMs ?? rec.intervalMs ?? MIN_SCHEDULE_INTERVAL_MS,
            );
            rec.nextRunAt = finishedAt + nextDelay;
          }

          if (conversation === undefined) {
            return {
              status: "running",
              checkpoint: { phase: "sleep", seq: seq + 1, runSeq },
            };
          }

          const notifyKey = `sub-${runSeq}`;
          const wakeKey = `w-${seq + 1}`;
          rec.wakeKey = wakeKey;
          const wakeText = formatScheduleWakeMessage({
            record: rec,
            ...(wakeDecision?.message === undefined ? {} : { message: wakeDecision.message }),
            ...(wakeDecision?.data === undefined ? {} : { data: wakeDecision.data }),
          });

          const submissionId = await conversation.admit(tx, {
            type: "input",
            content: [{ type: "text", text: wakeText }],
            whenBusy: "followUp",
            requestId: `schedule-wake:${scheduleId}:${runSeq}`,
            notify: { taskId: runtime.taskId, key: notifyKey },
          });

          return {
            status: "sleeping",
            checkpoint: {
              phase: "await_run",
              seq: seq + 1,
              runSeq,
              submissionId,
              notifyKey,
              shouldCompact: true,
            },
            signals: [SubmissionSettled.key(notifyKey), ScheduleControlSignal.key(wakeKey)],
          };
        }, context);
      },

      await_run: async (
        task: RunningTask<
          ScheduleRunnerInput,
          Extract<ScheduleRunnerCheckpoint, { phase: "await_run" }>,
          ScheduleRunnerResult
        >,
        runtime,
        context,
      ) => {
        const { scheduleId } = task.input;
        const { seq, runSeq, submissionId, notifyKey, shouldCompact } = task.state.checkpoint;
        const wake = task.state.wake;

        const settledSignal = await runtime.readSignal(SubmissionSettled, notifyKey, context);
        if (settledSignal?.kind === "value") {
          const settled = settledSignal.value;
          if (shouldCompact && settled.status === "done" && settled.type === "input") {
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(ScheduleDoc, runtime.conversationId);
              const rec = doc.schedules[scheduleId];
              if (rec !== undefined) delete rec.wakeKey;
              return {
                status: "running",
                checkpoint: {
                  phase: "compact",
                  seq: seq + 1,
                  runSeq,
                  answerEntryId: settled.answer,
                },
              };
            }, context);
            return;
          }

          await runtime.commit(async (tx) => {
            const doc = await tx.doc(ScheduleDoc, runtime.conversationId);
            const rec = doc.schedules[scheduleId];
            if (rec !== undefined) delete rec.wakeKey;
            return {
              status: "running",
              checkpoint: { phase: "sleep", seq: seq + 1, runSeq },
            };
          }, context);
          return;
        }

        if (wake?.reason === "signal" && wake.signal === ScheduleControlSignal.name) {
          const control = await runtime.readSignal(ScheduleControlSignal, wake.key, context);
          if (control?.kind === "value" && control.value.action === "stop") {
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
        }

        // Control signal woke us (e.g. update/pause) while the submission is still running; keep waiting for settlement.
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(ScheduleDoc, runtime.conversationId);
          const rec = doc.schedules[scheduleId];
          const nextSeq = seq + 1;
          const wakeKey = `w-${nextSeq}`;
          if (rec !== undefined) rec.wakeKey = wakeKey;
          return {
            status: "sleeping",
            checkpoint: {
              phase: "await_run",
              seq: nextSeq,
              runSeq,
              submissionId,
              notifyKey,
              shouldCompact,
            },
            signals: [SubmissionSettled.key(notifyKey), ScheduleControlSignal.key(wakeKey)],
          };
        }, context);
      },

      compact: async (
        task: RunningTask<
          ScheduleRunnerInput,
          Extract<ScheduleRunnerCheckpoint, { phase: "compact" }>,
          ScheduleRunnerResult
        >,
        runtime,
        context,
      ) => {
        const { seq, runSeq, answerEntryId } = task.state.checkpoint;
        await compactAfterScheduleRun(runtime, answerEntryId, context, onCompactingChange);
        await runtime.commit(
          () => ({
            status: "running",
            checkpoint: { phase: "sleep", seq: seq + 1, runSeq },
          }),
          context,
        );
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

export function createScheduleRuntimeExtension(
  sandbox: CodemodeSandboxBase,
  options?: {
    readonly onCompactingChange?: (conversationId: ConversationId, compacting: boolean) => void;
  },
): {
  readonly extension: Extension;
  readonly runnerTask: ScheduleRunnerTaskType;
} {
  const runnerTask = createScheduleRunnerTask(sandbox, options?.onCompactingChange);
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
          "Wake-up prompt delivered to this conversation as [schedule] when triggered (required for create).",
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
        description:
          "Delay in milliseconds from now before the first (or next) run. Must be >= 30000 for interval schedules or >= 1000 for one-shot schedules.",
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
          "If true, automatically pause the schedule after waking AI so AI decides when to resume or update it (default: false).",
      }),
    ),
    script: opt(
      str({
        description:
          "Optional QuickJS watchdog script (same async body syntax as codemode: `await tools.<name>(args)`, `load(key)`, `store(key, val)`, `getScheduleInfo()`). Runs cheaply before waking AI. Return false/null/undefined or `{ wake: false, nextDelayMs?, summary? }` to keep sleeping; return true, a non-empty string, or `{ wake: true, message?, data?, nextDelayMs?, pause? }` to wake AI; return `{ stop: true, reason? }` to finish. Pass '' on update to remove script.",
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
          "Optional maximum number of AI wake-ups before auto-completing (omit for unlimited).",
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
      prompt: record.prompt,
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
        "Manage durable scheduled wake-ups and watchdog workflows for this conversation. " +
        "Supports one-shot alarms and recurring intervals (minimum 30s), with an optional QuickJS watchdog script " +
        "(using the same `await tools.<name>(args)`, `load(key)`, `store(key, val)`, plus `getScheduleInfo()` API as codemode) " +
        "that checks conditions cheaply without waking the LLM unless needed. " +
        "When triggered, wakes this conversation with a `[schedule]` message and automatically compacts the conversation after the run finishes.",
      parameters: scheduleParameters,
      structuredOutputSchema: scheduleStructuredOutputSchema,
      callers: callersForExposure(options.exposure),
      replay: "unsafe",
      execute: async (args, api, context) => {
        const now = api.now();

        try {
          switch (args.action) {
            case "list": {
              const snapshot = await api.snapshot(ScheduleDoc, api.conversationId, context);
              const list = Object.values(snapshot?.schedules ?? {})
                .toSorted((a, b) => a.createdAt - b.createdAt)
                .map((rec) => formatScheduleSummary(rec));
              const text =
                list.length === 0
                  ? "No schedules configured in this conversation."
                  : JSON.stringify(list, null, 2);
              return {
                output: [{ type: "text", text }],
                structuredOutput: { ok: true, action: "list", schedules: list },
              };
            }

            case "test": {
              const snapshot = await api.snapshot(ScheduleDoc, api.conversationId, context);
              const existing = args.id ? snapshot?.schedules[args.id] : undefined;
              if (args.id !== undefined && existing === undefined) {
                return toolError("test", `Schedule "${args.id}" not found.`);
              }
              const code = args.script ?? existing?.script;
              if (code === undefined || code.trim().length === 0) {
                return toolError(
                  "test",
                  "Provide `script` or an `id` of a schedule with a script to test.",
                );
              }
              if (code.length > MAX_SCRIPT_CHARS) {
                return toolError(
                  "test",
                  `Script exceeds max length of ${MAX_SCRIPT_CHARS} characters.`,
                );
              }
              const testStore =
                args.store !== undefined
                  ? normalizeStoreObject(args.store)
                  : (existing?.store ?? {});
              const testResult = await runToolVerifyScript(
                options.sandbox,
                api,
                code,
                testStore,
                {
                  id: existing?.id ?? "test",
                  name: args.name ?? existing?.name ?? "test",
                  mode: args.mode ?? existing?.mode ?? "interval",
                  ...(existing?.intervalMs === undefined
                    ? {}
                    : { intervalMs: existing.intervalMs }),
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
              const resultPayload = copyJson(testResult as unknown as JsonObject, {
                omitUndefinedProperties: true,
              });
              return {
                output: [{ type: "text", text: JSON.stringify(resultPayload, null, 2) }],
                structuredOutput: {
                  ok: testResult.ok,
                  action: "test",
                  testResult: resultPayload,
                },
                ...(testResult.ok ? {} : { isError: true }),
              };
            }

            case "create": {
              const prompt = args.prompt?.trim();
              if (!prompt) {
                return toolError("create", "`prompt` is required when creating a schedule.");
              }
              if (prompt.length > MAX_PROMPT_CHARS) {
                return toolError(
                  "create",
                  `prompt exceeds max length of ${MAX_PROMPT_CHARS} characters.`,
                );
              }

              const mode: ScheduleMode =
                args.mode ?? (args.intervalMs !== undefined ? "interval" : "once");
              let intervalMs: number | undefined;
              if (mode === "interval") {
                if (args.intervalMs === undefined) {
                  return toolError("create", "`intervalMs` is required for mode='interval'.");
                }
                if (args.intervalMs < MIN_SCHEDULE_INTERVAL_MS) {
                  return toolError(
                    "create",
                    `intervalMs must be at least ${MIN_SCHEDULE_INTERVAL_MS}ms (30 seconds).`,
                  );
                }
                intervalMs = Math.floor(args.intervalMs);
              }

              const parsedRunAt = parseTimestamp(args.runAt, "runAt");
              const parsedExpiresAt = parseTimestamp(args.expiresAt, "expiresAt");
              if (parsedExpiresAt !== undefined && parsedExpiresAt <= now) {
                return toolError("create", "`expiresAt` must be in the future.");
              }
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
              } else if (intervalMs !== undefined) {
                nextRunAt = now + intervalMs;
              } else {
                return toolError(
                  "create",
                  "Specify `delayMs` or `runAt` for a one-shot schedule, or `intervalMs` for a recurring schedule.",
                );
              }

              const script =
                args.script !== undefined && args.script.trim().length > 0
                  ? args.script
                  : undefined;
              if (script !== undefined && script.length > MAX_SCRIPT_CHARS) {
                return toolError(
                  "create",
                  `script exceeds max length of ${MAX_SCRIPT_CHARS} characters.`,
                );
              }

              const initialStore = normalizeStoreObject(args.store);
              const scheduleId = `sch_${crypto.randomUUID().slice(0, 8)}`;
              const name =
                args.name?.trim() || truncateText(prompt.split(/\r?\n/)[0] ?? "Scheduled task", 60);

              let testResult: WatchdogExecutionOutcome | undefined;
              if (args.verifyScript === true && script !== undefined) {
                testResult = await runToolVerifyScript(
                  options.sandbox,
                  api,
                  script,
                  initialStore,
                  {
                    id: scheduleId,
                    name,
                    mode,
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
                const activeCount = Object.values(doc.schedules).filter(
                  (rec) => rec.status === "active" || rec.status === "paused",
                ).length;
                if (activeCount >= MAX_ACTIVE_SCHEDULES_PER_CONVERSATION) {
                  throw new Error(
                    `Maximum of ${MAX_ACTIVE_SCHEDULES_PER_CONVERSATION} active/paused schedules per conversation reached.`,
                  );
                }

                const record: ScheduleRecord = {
                  id: scheduleId,
                  name,
                  prompt,
                  mode,
                  ...(intervalMs === undefined ? {} : { intervalMs }),
                  pauseOnTrigger: args.pauseOnTrigger === true,
                  ...(script === undefined ? {} : { script }),
                  store: initialStore,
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

                const taskId = await tx.createTask(
                  options.runnerTask,
                  { scheduleId },
                  {
                    ownership: { kind: "conversation" },
                    background: true,
                  },
                );
                record.taskId = taskId;
                doc.schedules[scheduleId] = record;
                return formatScheduleSummary(record);
              }, context);

              return {
                output: [
                  {
                    type: "text",
                    text: JSON.stringify(
                      {
                        created: createdSummary,
                        ...(testResult === undefined ? {} : { verifyResult: testResult }),
                      },
                      null,
                      2,
                    ),
                  },
                ],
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
              let nextIntervalMs = existing.intervalMs;
              if (args.intervalMs !== undefined) {
                if (args.intervalMs < MIN_SCHEDULE_INTERVAL_MS) {
                  return toolError(
                    "update",
                    `intervalMs must be at least ${MIN_SCHEDULE_INTERVAL_MS}ms (30 seconds).`,
                  );
                }
                nextIntervalMs = Math.floor(args.intervalMs);
              }
              if (nextMode === "interval" && nextIntervalMs === undefined) {
                return toolError("update", "`intervalMs` is required for mode='interval'.");
              }

              const nextPrompt = args.prompt !== undefined ? args.prompt.trim() : existing.prompt;
              if (nextPrompt.length === 0) {
                return toolError("update", "`prompt` cannot be empty.");
              }
              if (nextPrompt.length > MAX_PROMPT_CHARS) {
                return toolError(
                  "update",
                  `prompt exceeds max length of ${MAX_PROMPT_CHARS} characters.`,
                );
              }

              const nextScript =
                args.script === undefined
                  ? existing.script
                  : args.script.trim().length === 0
                    ? undefined
                    : args.script;
              if (nextScript !== undefined && nextScript.length > MAX_SCRIPT_CHARS) {
                return toolError(
                  "update",
                  `script exceeds max length of ${MAX_SCRIPT_CHARS} characters.`,
                );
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
                rec.prompt = nextPrompt;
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
                  (args.script !== undefined || args.prompt !== undefined)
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
        "Create, inspect, test, pause, resume, or delete durable scheduled alarms and QuickJS watchdog workflows for this conversation",
    },
  );
}
