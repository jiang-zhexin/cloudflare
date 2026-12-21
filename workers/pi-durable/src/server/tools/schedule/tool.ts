import type { Context } from "@earendil-works/chord/context";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  defineTool,
  type ConversationId,
  type JsonObject,
  type ToolExecutionApi,
  type Tx,
} from "@earendil-works/pi-durable";
import { bool, int, map, obj, oneOf, opt, str, union, unknown } from "@earendil-works/pi-schema";

import { withToolPrompt } from "@/server/agent/system-prompt.ts";
import type { BuiltinToolExposure } from "@/shared/builtin-tools.ts";

import { callersForExposure } from "../shared.ts";
import {
  MAX_ACTIVE_SCHEDULES_PER_CONVERSATION,
  MAX_PROMPT_CHARS,
  MAX_SCRIPT_CHARS,
  MIN_SCHEDULE_INTERVAL_MS,
  normalizeStoreObject,
  parseTimestamp,
  resolveDelivery,
  runWatchdogScript,
  SCHEDULE_TOOL_NAME,
  ScheduleControlSignal,
  ScheduleDoc,
  truncateText,
  type ScheduleDelivery,
  type ScheduleMode,
  type ScheduleRecord,
  type ScheduleRunnerTaskType,
  type WatchdogExecutionOutcome,
  type WatchdogScheduleInfo,
} from "./runtime.ts";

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
  readonly exposure: BuiltinToolExposure;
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
