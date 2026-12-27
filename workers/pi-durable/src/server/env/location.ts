import {
  AgentDoc,
  configure,
  defineDoc,
  InboxDoc,
  LiveDoc,
  type ConversationId,
  type Extension,
  type Tx,
} from "@earendil-works/pi-durable";

import {
  EnvironmentEntry,
  type Author,
  type EnvironmentNames,
  type EnvironmentLocation,
} from "@/shared/entries.ts";
import { BUILTIN_SANDBOX_ENV_ID } from "@/shared/protocol.ts";

import { EnvPromptDoc } from "../agent/remote-context.ts";
import { ScheduleDoc, SCHEDULE_TASK_NAME } from "../tools/schedule/runtime.ts";

export const ConversationEnvDoc = defineDoc<{ revision?: number; grantId?: string }>({
  kind: "app.conversation-env",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({}),
  checkpointWhen: () => false,
});

export function assertRevision(actual = 0, expected = 0) {
  if (actual !== expected) throw new Error("执行环境已被更改，请确认目标环境后重试。");
}

/** A dormant watchdog can start tools without a live generation. Forking leaves it on the source. */
export async function assertMovable(tx: Tx, id: ConversationId, bash: boolean) {
  const live = await tx.doc(LiveDoc, id);
  const inbox = await tx.doc(InboxDoc, id);
  if (bash || live.run || live.compactions?.length || inbox.items.length)
    throw new Error("对话正在执行任务或有排队消息，请稍后切换。");
  // A deleted watch can still be finishing an admitted script.
  const running = await tx.scanTasks(
    { conversationId: id, kind: SCHEDULE_TASK_NAME, status: "running" },
    1,
  );
  if (running.items.length) throw new Error("计划任务正在执行，请稍后切换。");
  const doc = await tx.doc(ScheduleDoc, id);
  if (Object.values(doc.schedules).some((s) => s.running || s.status !== "completed"))
    throw new Error("该对话仍有计划任务。请删除任务或分叉到新环境，原任务将留在当前对话。");
}

type Location = { id: string; cwd?: string };

export async function moveConversation(
  tx: Tx,
  id: ConversationId,
  move: {
    target: { id: string; cwd: string };
    revision?: number;
    bash: boolean;
    powerShell?: Extension;
    author: Author;
    names: EnvironmentNames;
  },
) {
  const env = await tx.doc(ConversationEnvDoc, id);
  assertRevision(env.revision, move.revision);
  await assertMovable(tx, id, move.bash);
  const agent = await tx.doc(AgentDoc, id);
  const from = { id: env.grantId ?? BUILTIN_SANDBOX_ENV_ID, cwd: agent.cwd };
  env.grantId = move.target.id;
  env.revision = (env.revision ?? 0) + 1;
  const prompt = await tx.doc(EnvPromptDoc, id);
  delete prompt.snapshot;
  await configure(tx, id, {
    cwd: move.target.cwd,
    extensions: move.powerShell ? { add: [move.powerShell] } : null,
  });
  await recordMove(tx, id, move.author, from, move.target, move.names);
  return env.revision;
}

function snapshot({ id, cwd }: Location, grants: EnvironmentNames): EnvironmentLocation {
  return { id, cwd: cwd ?? null, alias: grants.find((grant) => grant.id === id)?.alias ?? null };
}
export async function recordMove(
  tx: Tx,
  id: ConversationId,
  author: Author,
  previous: Location,
  next: Location,
  grants: EnvironmentNames,
) {
  if (previous.id === next.id && previous.cwd === next.cwd) return;
  const from = snapshot(previous, grants);
  const to = snapshot(next, grants);
  await tx.appendEntry(EnvironmentEntry, id, {
    data: { author, from, to },
    model: [
      {
        role: "user",
        timestamp: Date.now(),
        content: `Execution location changed: ${JSON.stringify({ from, to })}. Recheck paths, files, tools and processes before relying on prior observations.`,
      },
    ],
  });
}
