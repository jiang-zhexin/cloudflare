// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { isAtBottom } from "@/client/chat-layout.ts";
import { ChatMarkdown } from "@/client/markdown/renderer.ts";

customElements.define("chat-markdown", ChatMarkdown);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

test("an expanding details panel does not unpin a viewer who just reached the bottom", () => {
  const viewport = document.createElement("div");
  Object.defineProperties(viewport, { scrollHeight: { value: 740 }, clientHeight: { value: 400 } });
  viewport.scrollTop = 319.5;
  expect(isAtBottom(viewport, 320)).toBe(true);
  viewport.scrollTop = 100;
  expect(isAtBottom(viewport, 320)).toBe(false);
  viewport.scrollTop = 340;
  expect(isAtBottom(viewport, 320)).toBe(true);
});

test("streaming coalesces frames and preserves finalized blocks and code scroll state", () => {
  const body = document.body.appendChild(new ChatMarkdown());
  const stream = { streaming: true, mode: "assistant" } as const;
  const prefix = "**first**\n\n```\n";
  body.update(prefix + "a", stream);
  body.update(prefix + "ab", stream);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersToNextFrame();
  const first = body.firstElementChild;
  const code = body.querySelector("code")!;
  expect(code.textContent).toBe("ab");
  code.parentElement!.scrollLeft = 8;
  body.update(prefix + "abc", stream);
  vi.advanceTimersToNextFrame();
  body.update(prefix + "abcd", stream);
  body.update(prefix + "final\n```", { mode: "assistant" });
  expect(vi.getTimerCount()).toBe(0);
  expect(body.firstElementChild).toBe(first);
  expect(body.querySelector("code")).toBe(code);
  expect(code.textContent).toBe("final");
  expect(code.parentElement!.scrollLeft).toBe(8);
});

test("clearing or removing a row cancels its pending frames without affecting other rows", () => {
  const row = document.body.appendChild(document.createElement("li"));
  const body = row.appendChild(new ChatMarkdown());
  const thinking = row.appendChild(new ChatMarkdown());
  const other = document.body.appendChild(new ChatMarkdown());
  thinking.update("thinking");
  thinking.update("stale", { streaming: true });
  thinking.update("");
  expect(thinking.hidden).toBe(true);
  body.update("removed", { streaming: true });
  other.update("visible", { streaming: true });
  row.remove();
  vi.advanceTimersToNextFrame();
  expect(row.textContent).toBe("");
  expect(other.textContent).toBe("visible");
  document.body.appendChild(row);
  body.update("new", { streaming: true });
  vi.advanceTimersToNextFrame();
  expect(row.textContent).toBe("new");
});

test("changing content policy never reuses HTML or artifact nodes across roles", () => {
  const body = document.body.appendChild(new ChatMarkdown());
  const text = "<strong>title</strong>\n\n```artifact\n<p>preview</p>\n```";
  body.update(text, { mode: "assistant" });
  expect(body.querySelector("iframe")).not.toBeNull();
  body.update(text);
  expect(body.querySelector("iframe")).toBeNull();
  expect(body.querySelector("strong")?.textContent).toBe("title");
  body.update(text, { mode: "user" });
  expect(body.querySelector("strong, iframe")).toBeNull();
  expect(body.textContent).toContain("<strong>title</strong>");
  body.update("**error**", { mode: "plain" });
  expect(body.childElementCount).toBe(0);
  expect(body.textContent).toBe("**error**");
  body.update("**error**", { mode: "assistant" });
  expect(body.querySelector("strong")?.textContent).toBe("error");
});
