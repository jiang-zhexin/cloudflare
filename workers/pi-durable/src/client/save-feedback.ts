import { ApiError, UnauthorizedError } from "./api.ts";

type SaveState = "idle" | "dirty" | "saving" | "success" | "error";

const labels: Record<SaveState, string> = {
  idle: "保存",
  dirty: "保存",
  saving: "保存中",
  success: "已保存",
  error: "重试",
};

export class SaveFeedback {
  #state: Exclude<SaveState, "dirty"> = "idle";
  #error = "";
  #timer?: number;

  get saving() {
    return this.#state === "saving";
  }

  reset() {
    window.clearTimeout(this.#timer);
    this.#state = "idle";
    this.#error = "";
  }

  async run(signal: AbortSignal | undefined, render: () => void, save: () => Promise<void>) {
    if (!signal || signal.aborted || this.saving) return;
    this.reset();
    this.#state = "saving";
    render();
    try {
      await save();
      if (signal.aborted) return;
      this.#state = "success";
      this.#timer = window.setTimeout(() => {
        this.reset();
        render();
      }, 1500);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof UnauthorizedError) {
        this.reset();
      } else {
        this.#state = "error";
        this.#error = error instanceof ApiError ? error.message : "保存失败，请重试。";
      }
    }
    render();
  }

  renderActions(root: HTMLElement | null, dirty: boolean, warning = "", locked = false) {
    if (!root) return;
    const button = root.querySelector<HTMLButtonElement>("[data-save-button]");
    const cancel = root.querySelector<HTMLButtonElement>('button[data-action^="discard-"]');
    const notice = root.querySelector<HTMLElement>("[data-save-notice]");
    if (!button || !cancel || !notice) return;

    const state = this.#state === "idle" && dirty ? "dirty" : this.#state;
    const label = root.dataset.label ?? "";
    button.dataset.feedback = state;
    button.disabled = locked || this.saving || !dirty;
    cancel.hidden = !dirty || this.saving;
    cancel.disabled = locked;
    if (button.textContent !== labels[state]) button.textContent = labels[state];
    button.setAttribute("aria-label", `${labels[state]}${label}`);
    this.#renderNotice(notice, label, warning);
  }

  renderAuto(control: HTMLElement, notice: HTMLElement, label: string) {
    control.dataset.feedback = this.#state;
    this.#renderNotice(notice, label, "");
  }

  #renderNotice(notice: HTMLElement, label: string, warning: string) {
    const success = this.#state === "success";
    const message = success ? `${label}已保存。` : this.#error || warning;
    notice.classList.toggle("visually-hidden", success || !message);
    if (notice.textContent !== message) notice.textContent = message;
  }
}
