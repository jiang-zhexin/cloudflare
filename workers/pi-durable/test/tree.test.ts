import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID, type EntryId, type EntryRecord } from "@earendil-works/pi-durable";
import { expect, test } from "vitest";

import { createConversationTreeBuilder } from "@/server/agent/tree.ts";

function entry(id: number, kind: string, model?: EntryRecord["model"]): EntryRecord {
  return { id: id as EntryId, conversationId: ROOT_CONVERSATION_ID, kind, model };
}

const prompt = entry(1, "pi.user", [{ role: "user", content: "question", timestamp: 1 }]);
const tool = (id: number) =>
  entry(id, "pi.assistant", [
    fauxAssistantMessage(fauxToolCall("read", {}, { id: String(id) }), { stopReason: "toolUse" }),
  ]);
const answer = entry(9, "pi.assistant", [fauxAssistantMessage("done")]);

test("a compaction preserves the turn across tool calls", () => {
  const tree = createConversationTreeBuilder(ROOT_CONVERSATION_ID, new Set([7]));
  tree.append(prompt);
  tree.append(tool(2));
  tree.append(entry(3, "pi.tool-result"));
  tree.append(
    entry(4, "pi.compaction", [
      { role: "user", content: "<summary>context</summary>", timestamp: 4 },
    ]),
  );
  tree.append(tool(5));
  tree.append(entry(6, "pi.tool-result"));
  tree.append(tool(7));
  tree.append(entry(8, "pi.tool-result"));
  tree.append(answer);

  expect(tree.finish().nodes).toMatchObject([
    {
      role: "user",
      entryId: 1,
      toolCount: 3,
      replyEntryId: 9,
      replyPreview: "done",
      forkAtEntryId: 9,
      isForkPoint: true,
    },
    { role: "system", entryId: 4, preview: "上下文已压缩摘要" },
  ]);
});

test("a fork on a compaction marker belongs only to the marker, not its enclosing turn", () => {
  const tree = createConversationTreeBuilder(ROOT_CONVERSATION_ID, new Set([3]));
  tree.append(prompt);
  tree.append(entry(3, "pi.compaction"));
  tree.append(answer);
  const { nodes } = tree.finish();
  expect(nodes[0]?.isForkPoint).toBeUndefined();
  expect(nodes[1]?.isForkPoint).toBe(true);
});

test.each(["handoff", "<summary>handoff</summary>"])(
  "reset always ends the turn: %s",
  (content) => {
    const tree = createConversationTreeBuilder(ROOT_CONVERSATION_ID);
    tree.append(prompt);
    tree.append(entry(3, "pi.reset", [{ role: "user", content, timestamp: 3 }]));
    tree.append(answer);
    expect(tree.finish().nodes).toMatchObject([
      { role: "user", forkAtEntryId: 1 },
      { role: "system", preview: "上下文已重置" },
      { role: "assistant", preview: "done" },
    ]);
  },
);
