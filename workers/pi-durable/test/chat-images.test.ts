// @vitest-environment happy-dom
import { readFileSync } from "node:fs";

import {
  ROOT_CONVERSATION_ID,
  type EntryId,
  type EntryLoader,
  type JsonObject,
} from "@earendil-works/pi-durable";
import { expect, test, vi } from "vitest";

import { renderMessageImages } from "@/client/chat-images.ts";
import { ConversationModel } from "@/client/conversation-model.ts";
import { createInitialSessionState, createMessageSelector } from "@/client/session-state.ts";
import { renderToolCalls } from "@/client/tools/render.ts";

const token = "a".repeat(32);
const image = {
  mimeType: "image/jpeg",
  mediaRef: { kind: "entry", entryId: 4, index: 0, token },
} as const;

const queued = {
  mimeType: image.mimeType,
  mediaRef: { kind: "inbox", conversationId: 1, submissionId: 3, index: 0, token },
} as const;

test("only a previewed file loses its chip; both references remain editable", () => {
  const file = { kind: "file", grantId: "a", token, path: "/notes", filename: "notes" };
  const attachments = [file, { ...file, path: "/capture", filename: "capture" }];
  const data = { author: { id: "1", name: "A" }, attachments, imageAttachmentIndices: [1] };
  const content: JsonObject[] = [
    { type: "text", text: "" },
    { type: "image", data: "", ...queued },
  ];
  const item = { id: 3, mode: "steer", entry: { kind: "app.user", data }, content };
  const docs = { "pi.inbox": { items: [item] } };
  const { tail } = createMessageSelector()({
    ...createInitialSessionState(),
    view: { conversation: { id: ROOT_CONVERSATION_ID }, docs, entries: [] },
  });
  const row = tail[0];
  expect(row?.images).toEqual([queued]);
  expect(row?.files).toEqual([file]);
  expect(row?.attachments).toEqual(attachments);
});

test("a queued thumbnail can become a committed image without replacing unrelated thumbnails", () => {
  const el = document.createElement("div");
  renderMessageImages(el, [image, queued], "p", "图片");
  const first = el.firstElementChild;
  expect(el.lastElementChild?.querySelector("img")?.getAttribute("src")).toBe(
    `/media/p/i/1/3/0/${token}.jpg`,
  );
  renderMessageImages(el, [image], "p", "图片");
  expect(el.firstElementChild).toBe(first);
  expect(el.childElementCount).toBe(1);
});

test("a paged tool result shows only signed images on expansion, preserving the open call on changes", () => {
  const block = { ...image, type: "image", data: "" } as const;
  const select = createMessageSelector();
  const calls = (toolName: string) => {
    const model = new ConversationModel(vi.fn<EntryLoader>());
    const state = model.receive({
      conversation: { id: ROOT_CONVERSATION_ID },
      docs: {},
      entries: [
        {
          conversationId: ROOT_CONVERSATION_ID,
          id: 4 as EntryId,
          kind: "pi.tool-result",
          model: [
            {
              role: "toolResult",
              toolName,
              toolCallId: "c",
              isError: false,
              timestamp: 1,
              content: [block, { type: "image", mimeType: "image/jpeg", data: "PRIVATE" }],
            },
          ],
        },
      ],
    });
    const messages = select({ ...createInitialSessionState(), activeConversationId: 1, ...state });
    return [...messages.history, ...messages.tail][0]?.toolCalls ?? [];
  };
  const template = document.createElement("template");
  template.innerHTML = readFileSync("src/pages/project/index.astro", "utf8")
    .split("<template data-tool-call-template>")[1]!
    .split("</template>")[0]!;
  const container = document.createElement("div");
  const results = calls("read");
  expect(results[0]?.images).toEqual([image]);
  const update = (items: typeof results) => renderToolCalls(container, items, template, "p");
  update(results);
  expect(container.querySelector("img")).toBeNull();
  const details = container.querySelector("details")!;
  details.open = true;
  update(results);
  const button = details.querySelector<HTMLButtonElement>("[data-action=preview-image]")!;
  expect(button.dataset.imageSrc).toBe(`/media/p/e/4/0/${token}.jpg`);
  expect(details.innerHTML).not.toContain("PRIVATE");
  update(results);
  expect(details.querySelector("button")).toBe(button);
  const privateCall = calls("codemode");
  expect(privateCall[0]?.images).toBeUndefined();
  update(privateCall);
  expect(container.querySelector("details")).toBe(details);
  expect(details.open).toBe(true);
  expect(details.querySelector("img")).toBeNull();
});
