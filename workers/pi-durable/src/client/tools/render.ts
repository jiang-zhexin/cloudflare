import { renderMessageImages } from "@/client/chat-images.ts";
import { updateWithBottomFollow } from "@/client/chat-layout.ts";
import { highlightCodeElement } from "@/client/markdown/highlight.ts";
import {
  isToolCallActive,
  type ToolCallView,
  type ToolCallStatus,
} from "@/client/session-state.ts";

import { outputSections, presentTool, type Section } from "./presentation.ts";

const statuses: Record<ToolCallStatus, string> = {
  pending: "等待中",
  running: "运行中",
  sleeping: "休眠中",
  waiting: "等待中",
  ok: "",
  error: "执行失败",
  cancelled: "已取消",
};

function setText(element: Element, value: string) {
  if (element.textContent !== value) element.textContent = value;
}

function renderSections(
  container: Element,
  sections: Section[],
  template: HTMLTemplateElement,
  pending: boolean,
  live: boolean,
) {
  while (container.children.length > sections.length) container.lastElementChild?.remove();
  sections.forEach(({ label, content, language }, index) => {
    let section = container.children[index];
    if (!section) {
      section = template.content
        .querySelector("[data-tool-section]")!
        .cloneNode(true) as HTMLElement;
      container.appendChild(section);
    }
    section.classList.toggle("is-error", label === "错误");
    setText(section.querySelector(".tool-section-label")!, label);
    const pre = section.querySelector("pre")!;
    pre.setAttribute("aria-label", label);
    const code = pre.querySelector("code")!;
    const viewport = live ? pre : undefined;
    if (language && !pending && content.length <= 100_000) {
      highlightCodeElement(code, content, language, viewport);
    } else if (code.dataset.highlightSig !== undefined || code.textContent !== content) {
      updateWithBottomFollow(viewport, () => {
        delete code.dataset.highlightSig;
        delete code.dataset.highlighted;
        code.textContent = content;
      });
    }
  });
}

function updateCall(
  details: HTMLDetailsElement,
  call: ToolCallView,
  template: HTMLTemplateElement,
  projectId: string,
) {
  const view = presentTool(call);
  const summary = details.querySelector("summary")!;
  const meta = [view.meta];
  for (const [key, value] of Object.entries(view.extra ?? {})) {
    meta.push(`${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  }
  if (call.durationMs !== undefined) {
    const ms = call.durationMs;
    meta.push(ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);
  }
  const nested = call.nestedCalls ?? [];
  const active = isToolCallActive(call.status);
  const live = active || (details.open && details.dataset.active === "true");
  details.dataset.status = call.status;
  details.dataset.active = String(active);
  setText(summary.querySelector(".tool-call-name")!, call.name);
  const preview = summary.querySelector<HTMLElement>(".tool-call-preview")!;
  preview.toggleAttribute("data-collapsed-only", Boolean(view.collapsedSummaryOnly));
  const previewText = view.summary || (nested.length ? `${nested.length} 次子调用` : "");
  if (preview.textContent !== previewText) {
    preview.textContent = previewText;
    preview.title = previewText;
  }
  setText(summary.querySelector(".tool-call-meta")!, meta.filter(Boolean).join(" · "));
  setText(summary.querySelector(".tool-call-status")!, statuses[call.status]);

  const renderBody = () => {
    if (!details.open) return;
    const body = details.querySelector(".tool-call-body")!;
    const pending = call.status === "pending";
    renderSections(
      body.querySelector(":scope > [data-tool-inputs]")!,
      view.inputs(),
      template,
      pending,
      live,
    );
    const group = body.querySelector<HTMLElement>(":scope > [data-tool-nested]")!;
    group.hidden = nested.length === 0;
    renderToolCalls(
      group.querySelector<HTMLElement>("[data-tool-list]")!,
      nested,
      template,
      projectId,
    );
    renderMessageImages(
      body.querySelector<HTMLElement>(":scope > [data-tool-images]")!,
      call.images,
      projectId,
      "工具返回的图片",
    );
    renderSections(
      body.querySelector(":scope > [data-tool-outputs]")!,
      outputSections(call, view),
      template,
      pending,
      live,
    );
  };
  details.ontoggle = renderBody;
  renderBody();
}

export function renderToolCalls(
  container: HTMLElement,
  calls: readonly ToolCallView[],
  template: HTMLTemplateElement,
  projectId: string,
) {
  container.hidden = calls.length === 0;
  const existing = new Map<string, HTMLDetailsElement>();
  for (const node of container.children) {
    if (node instanceof HTMLDetailsElement && node.dataset.callId)
      existing.set(node.dataset.callId, node);
  }
  calls.forEach((call, index) => {
    let details = existing.get(call.callId);
    if (!details) {
      details = template.content.querySelector("details")!.cloneNode(true) as HTMLDetailsElement;
      details.dataset.callId = call.callId;
    }
    existing.delete(call.callId);
    const current = container.children.item(index);
    if (details !== current) container.insertBefore(details, current);
    updateCall(details, call, template, projectId);
  });
  for (const stale of existing.values()) stale.remove();
}
