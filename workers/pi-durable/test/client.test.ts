import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  ROOT_CONVERSATION_ID,
  type EntryRecord,
  type EntryId,
  type EntryLoader,
} from "@earendil-works/pi-durable";
import { test, expect, vi, assert, onTestFinished } from "vitest";

import { ConversationModel } from "@/client/conversation-model.ts";
import { DraftStore, uploadPending, localAttachment } from "@/client/draft.ts";
import { PiSessionClient, Disconnected } from "@/client/session-client.ts";
import {
  createInitialSessionState,
  createMessageSelector,
  deriveContextUsage,
} from "@/client/session-state.ts";
import { environmentChange } from "@/shared/entries.ts";
import { parseClientCommand, type ServerEvent } from "@/shared/protocol.ts";

function entry(id: number): EntryRecord {
  return {
    id: id as EntryId,
    conversationId: ROOT_CONVERSATION_ID,
    kind: "pi.user",
    model: [{ role: "user", content: "[name]\nbody", timestamp: id }],
  };
}

function view(ids: number[], before?: number) {
  return {
    conversation: { id: ROOT_CONVERSATION_ID },
    docs: {},
    entries: ids.map(entry),
    before: before as EntryId | undefined,
  };
}

test("a new window preserves sparse history, fills a gap once, and reveals a distant target with two bounded queries", async () => {
  const load = vi.fn<EntryLoader>(async (query) => ({
    items: query.minEntryId === undefined ? [entry(7), entry(3)] : [entry(query.minEntryId)],
  }));
  const model = new ConversationModel(load);
  model.receive(view([23, 39], 19));
  const state = model.receive(view([503], 490));
  const gap = state.items.find((item) => item.kind === "gap");
  assert(gap);
  await Promise.all([model.load(gap), model.load(gap)]);
  expect(load).toHaveBeenCalledTimes(1);
  await model.reveal(7);
  expect(load).toHaveBeenCalledTimes(3);
  expect(
    model.current().items.map((item) => (item.kind === "entry" ? item.entry.id : item.kind)),
  ).toEqual([3, 7, "gap", 23, 39, 40, 503]);
});

test("legacy moves keep separators in paths and never expose revoked grant IDs", () => {
  const move = { author: { id: "a", name: "A" }, from: "old-id · /root", to: "new-id · /a · b" };
  const text = environmentChange(move, [{ id: "new-id", alias: "armbian" }]);
  expect(text).toContain("armbian");
  expect(text).toContain("/a · b");
  expect(text).not.toContain("old-id");
});

test.each([
  ["manual", "手动压缩"],
  ["overflow", "溢出压缩"],
])("chat and context usage recognize %s compaction but not resets", (reason, sourceLabel) => {
  const model = new ConversationModel(vi.fn<EntryLoader>());
  const raw = view([1]);
  raw.entries.push({
    ...entry(2),
    kind: "pi.compaction",
    data: { reason },
    model: [{ role: "user", content: "<summary>  context  </summary>", timestamp: 2 }],
  });
  const initial = { ...createInitialSessionState(), activeConversationId: 1 };
  const state = { ...initial, ...model.receive(raw) };
  expect(createMessageSelector()(state).history).toMatchObject([
    { role: "user", speaker: "用户", text: "[name]\nbody" },
    {
      role: "system",
      compaction: {
        summary: "context",
        sourceLabel,
      },
    },
  ]);
  expect(deriveContextUsage(state).compacted).toBe(true);

  const handoff: EntryRecord = {
    ...entry(3),
    kind: "pi.reset",
    model: [{ role: "user", content: "<summary>handoff</summary>", timestamp: 3 }],
  };
  const reset = { ...initial, ...model.receive({ ...raw, entries: [...raw.entries, handoff] }) };
  expect(deriveContextUsage(reset).compacted).toBe(false);
  expect(createMessageSelector()(reset).history).toHaveLength(2);
});

test("structured authors, schedule triggers and notifications use their own metadata", () => {
  const model = new ConversationModel(vi.fn<EntryLoader>());
  const raw = view([]);
  const data = { scheduleId: "s", scheduleName: "review", runSeq: 2, at: 3 };
  raw.entries.push(
    {
      ...entry(1),
      kind: "app.user",
      data: { author: { id: "a", name: "Alice" } },
      model: [
        {
          role: "user",
          content: [
            { type: "text", text: "[Alice]\n" },
            { type: "text", text: "[Bob]\nhello" },
          ],
          timestamp: 1,
        },
      ],
    },
    {
      ...entry(2),
      kind: "app.schedule-trigger",
      data,
      model: [
        {
          role: "user",
          content: [
            { type: "text", text: "[Scheduled Trigger #2 · review (id: s)]\n\n" },
            { type: "text", text: "check" },
          ],
          timestamp: 2,
        },
      ],
    },
    {
      ...entry(3),
      kind: "app.schedule-report",
      data: { ...data, level: "error", message: "failed" },
    },
  );
  const state = { ...createInitialSessionState(), activeConversationId: 1, ...model.receive(raw) };
  expect(createMessageSelector()(state).history).toMatchObject([
    { speaker: "Alice", text: "[Bob]\nhello" },
    { speaker: "review", text: "check", meta: "定时唤醒 · 第 2 次" },
    { speaker: "review", text: "failed", isError: true, timestamp: 3 },
  ]);
});

test("streaming leaves the committed rows and transcript untouched", () => {
  const model = new ConversationModel(vi.fn<EntryLoader>());
  const select = createMessageSelector();
  const state = {
    ...createInitialSessionState(),
    activeConversationId: 1,
    ...model.receive(view([4])),
  };
  const first = select(state);
  const next = model.apply([["s", ["docs", "pi.live"], { generation: { startedAt: 1 } }]]);
  expect(next.items).toBe(state.items);
  expect(select({ ...state, ...next }).history).toBe(first.history);
  expect(first.history[0]).toMatchObject({ speaker: "用户", text: "[name]\nbody" });
});

test("tool progress updates the owning assistant row without rebuilding preceding history", () => {
  const select = createMessageSelector();
  const model = new ConversationModel(vi.fn<EntryLoader>());
  const raw = view([1]);
  raw.entries.push({
    id: 2 as EntryId,
    kind: "pi.assistant",
    conversationId: ROOT_CONVERSATION_ID,
    model: [fauxAssistantMessage(fauxToolCall("test", {}, { id: "t" }), { stopReason: "toolUse" })],
  });
  const state = { ...createInitialSessionState(), activeConversationId: 1 };
  const progress = (output: string) =>
    select({
      ...state,
      ...model.receive({
        ...raw,
        docs: { "pi.live": { tools: [{ callId: "t", status: "running", output }] } },
      }),
    });
  const first = progress("hello");
  const next = progress("world");
  expect(first.history.length).toBe(1);
  expect(first.history).toBe(next.history);
  expect(first.tail[0]?.toolCalls?.[0]?.output).toBe("hello");
  expect(next.tail[0]?.toolCalls?.[0]?.output).toBe("world");
});

test("attachment upload retries keep order, reuse successful files and never retarget restored refs", async () => {
  const first = localAttachment(new File(["a"], "a.txt"));
  const second = localAttachment(new File(["b"], "b.txt"));
  const files = [first, second];
  const ref = (filename: string, grantId: string) => ({
    filename,
    path: "/" + filename,
    size: 1,
    grantId,
    digest: "abc",
    kind: "upload" as const,
    token: "token",
  });
  const upload = vi.fn(async (file: File) => ref(file.name, "a"));
  upload.mockResolvedValueOnce(ref("a.txt", "a")).mockRejectedValueOnce(new Error("offline"));
  await expect(uploadPending(files, "a", upload)).rejects.toThrow("offline");
  const done = await uploadPending(files, "a", upload);
  expect(done).toEqual([ref("a.txt", "a"), ref("b.txt", "a")]);
  expect(upload).toHaveBeenCalledTimes(3);
  const restored = { id: "old", name: "b.txt", ref: done[1]! };
  expect(await uploadPending([first, restored], "b", async (file) => ref(file.name, "b"))).toEqual([
    ref("a.txt", "b"),
    ref("b.txt", "a"),
  ]);
});

test("draft isolation, attachment recovery before newer typing, and retry identity", () => {
  const store = new DraftStore("a", "b");
  const file = localAttachment(new File(["test"], "test.txt"));
  store.set("1", { text: "one", attachments: [file] });
  const id = store.begin("1", "send");
  store.finish("1", "unknown");
  expect(store.begin("1", "send")).toBe(id);
  store.set("1", { text: "two", attachments: [] });
  store.finish("1", "rejected");
  expect(store.get("1")).toEqual({ text: "one\ntwo", attachments: [file] });
  const fork = "fork:1:2";
  store.prepend(fork, { text: "edit", attachments: [file] });
  store.removeAttachment(fork, file.id);
  expect(store.get(fork)).toEqual({ text: "edit", attachments: [] });
  expect(store.get("1").attachments).toEqual([file]);
});

function connectedClient() {
  class Socket extends EventTarget {
    static OPEN = 1;
    static current: Socket;
    readyState = Socket.OPEN;
    constructor() {
      super();
      Socket.current = this;
    }
    send = vi.fn<(message: string) => void>();
    close() {}
    receive(event: ServerEvent) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
    }
  }
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", new EventTarget());
  const client = new PiSessionClient("project", 1);
  client.connect();
  const socket = Socket.current;
  socket.dispatchEvent(new Event("open"));
  socket.receive({ type: "conversation.view", conversationId: 1, watchId: 3, view: view([4]) });
  socket.send.mockClear();
  return { client, socket };
}

test("each newly opened view requests private returns without a protocol flag", async () => {
  const { client, socket } = connectedClient();
  const receive = vi.fn();
  client.onReturn = receive;
  socket.receive({ type: "conversation.view", conversationId: 1, watchId: 4, view: view([4]) });
  const sent = socket.send.mock.lastCall;
  assert(sent);
  const command = parseClientCommand(sent[0]);
  expect(command).toMatchObject({ type: "conversation.takeReturn", conversationId: 1 });
  const returned = { text: "restored", attachments: [] };
  socket.receive({
    type: "command.result",
    requestId: command.requestId,
    command: command.type,
    ok: true,
    returned,
  });
  await Promise.resolve();
  expect(receive).toHaveBeenCalledWith(1, returned);
  client.disconnect();
});

test("manual compaction settles without a live update and ignores results after navigation", async () => {
  const { client, socket } = connectedClient();
  function start() {
    const done = client.compactConversation();
    const sent = socket.send.mock.lastCall;
    assert(sent);
    const { requestId, type } = parseClientCommand(sent[0]);
    expect(type).toBe("conversation.compact");
    const reject = () =>
      socket.receive({
        type: "command.result",
        command: type,
        requestId,
        ok: false,
        error: { code: "command_failed", message: "暂无可压缩的历史消息。" },
      });
    return { done, reject };
  }
  const first = start();
  expect(deriveContextUsage(client.state).compacting).toBe(true);
  await client.compactConversation();
  expect(socket.send).toHaveBeenCalledTimes(1);
  first.reject();
  await first.done;
  expect(deriveContextUsage(client.state).compacting).toBe(false);
  expect(client.state.error).toContain("暂无可压缩");
  const second = start();
  client.openConversation(2);
  second.reject();
  await second.done;
  expect(client.state.error).toBeNull();
  expect(client.state.compactPending).toBe(false);
  client.disconnect();
});

test("out-of-order results, stale watches and connection loss", async () => {
  const { client, socket } = connectedClient();
  socket.receive({ type: "conversation.view", conversationId: 1, watchId: 2, view: view([2]) });
  socket.receive({ type: "conversation.ops", conversationId: 1, watchId: 2, ops: [["r", {}]] });
  expect(client.state.view?.entries[0]?.id).toBe(4);
  const command = {
    type: "prompt.submit",
    conversationId: 1,
    content: "hello",
    whenBusy: "steer",
  } as const;
  const send = (id: string) => client.submit(command, id);
  const first = send("1");
  const second = send("2");
  const result = {
    type: "command.result",
    command: command.type,
    conversationId: 1,
    ok: true,
  } as const;
  socket.receive({ ...result, requestId: "2" });
  await second;
  socket.receive({
    ...result,
    requestId: "1",
    ok: false,
    error: { code: "command_failed", message: "rejected" },
  });
  await expect(first).rejects.toThrow("rejected");
  const third = send("3");
  client.disconnect();
  socket.receive({ ...result, requestId: "3" });
  await expect(third).rejects.toBeInstanceOf(Disconnected);
});
