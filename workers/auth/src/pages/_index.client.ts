import { authClient } from "@/lib/auth-client.ts";

function parseAvatarUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value, location.origin);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return url.href;
    }
  } catch {
    // Ignore invalid avatar URLs and fall back to initials.
  }
  return null;
}

class AccountWorkspace extends HTMLElement {
  #controller?: AbortController;

  get #avatarFallback() {
    return this.querySelector<HTMLElement>("[data-avatar-fallback]");
  }

  get #avatarImage() {
    return this.querySelector<HTMLImageElement>("[data-avatar-image]");
  }

  get #profileName() {
    return this.querySelector<HTMLElement>("[data-profile-name]");
  }

  get #profileEmail() {
    return this.querySelector<HTMLElement>("[data-profile-email]");
  }

  get #status() {
    return this.querySelector<HTMLElement>("[data-status]");
  }

  get #signOutButton() {
    return this.querySelector<HTMLButtonElement>('button[data-action="sign-out"]');
  }

  get #revokeOthersButton() {
    return this.querySelector<HTMLButtonElement>('button[data-action="revoke-others"]');
  }

  connectedCallback() {
    this.#controller?.abort();
    this.#controller = new AbortController();
    const { signal } = this.#controller;

    this.addEventListener("click", (event) => void this.#onClick(event), { signal });
    void this.#load(signal);
  }

  disconnectedCallback() {
    this.#controller?.abort();
  }

  #setStatus(message: string) {
    if (this.#status) this.#status.textContent = message;
  }

  #renderAvatar(displayName: string, imageUrl: string | null | undefined, signal: AbortSignal) {
    const fallback = this.#avatarFallback;
    const image = this.#avatarImage;

    const initial = [...displayName.trim()][0]?.toUpperCase() ?? "?";
    if (fallback) {
      fallback.textContent = initial;
      fallback.hidden = false;
    }

    if (!image) return;

    const safeUrl = parseAvatarUrl(imageUrl);
    if (!safeUrl) {
      image.hidden = true;
      image.removeAttribute("src");
      return;
    }

    const showImage = () => {
      if (fallback) fallback.hidden = true;
      image.hidden = false;
    };

    const showFallback = () => {
      image.hidden = true;
      image.removeAttribute("src");
      if (fallback) fallback.hidden = false;
    };

    image.hidden = true;
    image.addEventListener("load", showImage, { once: true, signal });
    image.addEventListener("error", showFallback, { once: true, signal });
    image.src = safeUrl;

    if (image.complete && image.naturalWidth > 0) {
      showImage();
    }
  }

  async #load(signal: AbortSignal) {
    let result: Awaited<ReturnType<typeof authClient.getSession<{}>>>;
    try {
      result = await authClient.getSession();
    } catch {
      if (signal.aborted) return;
      this.hidden = false;
      this.#setStatus("无法验证登录状态，请刷新页面重试。");
      return;
    }

    if (signal.aborted) return;

    const { data, error } = result;
    if (!data) {
      if (!error || error.status === 401) {
        location.replace("/login");
        return;
      }
      this.hidden = false;
      this.#setStatus("无法验证登录状态，请刷新页面重试。");
      return;
    }

    const displayName = data.user.name || data.user.email;
    this.#renderAvatar(displayName, data.user.image, signal);
    if (this.#profileName) this.#profileName.textContent = displayName;
    if (this.#profileEmail) this.#profileEmail.textContent = data.user.email;
    if (this.#signOutButton) this.#signOutButton.disabled = false;
    if (this.#revokeOthersButton) this.#revokeOthersButton.disabled = false;
    this.#setStatus("");
    this.hidden = false;
  }

  async #onClick(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>("button[data-action]");
    const signal = this.#controller?.signal;
    if (!button || button.disabled || !signal) return;

    switch (button.dataset.action) {
      case "sign-out":
        await this.#signOut(button, signal);
        break;
      case "revoke-others":
        await this.#revokeOtherSessions(button, signal);
        break;
    }
  }

  async #signOut(button: HTMLButtonElement, signal: AbortSignal) {
    button.disabled = true;
    this.#setStatus("");
    try {
      const { error } = await authClient.signOut();
      if (signal.aborted) return;
      if (error) {
        button.disabled = false;
        this.#setStatus("退出登录失败，请稍后重试。");
        return;
      }
      location.replace("/login");
    } catch {
      if (signal.aborted) return;
      button.disabled = false;
      this.#setStatus("网络异常，退出登录失败。");
    }
  }

  async #revokeOtherSessions(button: HTMLButtonElement, signal: AbortSignal) {
    button.disabled = true;
    this.#setStatus("");
    try {
      const { error } = await authClient.revokeOtherSessions();
      if (signal.aborted) return;
      this.#setStatus(error ? "退出其他会话失败，请稍后重试。" : "已退出其他会话。");
    } catch {
      if (signal.aborted) return;
      this.#setStatus("网络异常，退出其他会话失败。");
    } finally {
      if (!signal.aborted) button.disabled = false;
    }
  }
}

customElements.define("account-workspace", AccountWorkspace);
