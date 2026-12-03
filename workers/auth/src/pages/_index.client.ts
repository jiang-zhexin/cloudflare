import { authClient } from "@/lib/auth-client.ts";

const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});

function formatDevice(ua: string | null | undefined): string {
  if (!ua) return "未知设备";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Chrome\//.test(ua)
      ? "Chrome"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Safari\//.test(ua)
          ? "Safari"
          : "";
  const os = /Windows/.test(ua)
    ? "Windows"
    : /iPhone|iPad/.test(ua)
      ? "iOS"
      : /Mac OS X/.test(ua)
        ? "macOS"
        : /Android/.test(ua)
          ? "Android"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  if (browser && os) return `${browser} · ${os}`;
  return browser || os || ua;
}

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
  #currentSessionId?: string;
  #sessionTokens = new WeakMap<HTMLButtonElement, string>();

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

  get #sessionList() {
    return this.querySelector<HTMLUListElement>("[data-session-list]");
  }

  get #sessionTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-session-template]");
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
    this.#currentSessionId = data.session.id;
    this.#renderAvatar(displayName, data.user.image, signal);
    if (this.#profileName) this.#profileName.textContent = displayName;
    if (this.#profileEmail) this.#profileEmail.textContent = data.user.email;
    if (this.#signOutButton) this.#signOutButton.disabled = false;
    this.hidden = false;

    await this.#loadSessions(signal);
  }

  async #loadSessions(signal: AbortSignal) {
    const sessionList = this.#sessionList;
    const sessionTemplate = this.#sessionTemplate;
    const currentSessionId = this.#currentSessionId;
    if (!sessionList || !sessionTemplate || !currentSessionId) return;

    try {
      const { data: sessions, error } = await authClient.listSessions();
      if (signal.aborted) return;

      if (error || !sessions) {
        this.#setStatus("无法读取会话列表，请稍后重试。");
        sessionList.replaceChildren();
        if (this.#revokeOthersButton) this.#revokeOthersButton.disabled = true;
        return;
      }

      const ordered = sessions.toSorted((a, b) => {
        if (a.id === currentSessionId) return -1;
        if (b.id === currentSessionId) return 1;
        return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
      });

      const nodes = ordered.map((item) => {
        const fragment = sessionTemplate.content.cloneNode(true) as DocumentFragment;
        const label = formatDevice(item.userAgent);
        const isCurrent = item.id === currentSessionId;

        const labelEl = fragment.querySelector("[data-label]");
        const badgeEl = fragment.querySelector<HTMLElement>(".badge");
        const detailsEl = fragment.querySelector("[data-details]");
        const button = fragment.querySelector<HTMLButtonElement>(
          'button[data-action="revoke-session"]',
        );

        if (labelEl) labelEl.textContent = label;
        if (badgeEl) badgeEl.hidden = !isCurrent;
        if (detailsEl) {
          const createdAt = dateFormatter.format(new Date(item.createdAt));
          detailsEl.textContent = [item.ipAddress, `登录于 ${createdAt}`]
            .filter(Boolean)
            .join(" · ");
        }

        if (button) {
          button.disabled = isCurrent;
          if (!isCurrent) {
            this.#sessionTokens.set(button, item.token);
            button.setAttribute("aria-label", `撤销会话：${label}`);
          }
        }

        return fragment;
      });

      sessionList.replaceChildren(...nodes);
      this.#setStatus(nodes.length === 0 ? "暂无活跃会话。" : "");
      if (this.#revokeOthersButton) {
        this.#revokeOthersButton.disabled = !ordered.some((item) => item.id !== currentSessionId);
      }
    } catch {
      if (signal.aborted) return;
      this.#setStatus("网络异常，无法读取会话列表。");
      sessionList.replaceChildren();
      if (this.#revokeOthersButton) this.#revokeOthersButton.disabled = true;
    }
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
      case "revoke-session": {
        const token = this.#sessionTokens.get(button);
        if (token) await this.#revokeSession(button, token, signal);
        break;
      }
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
      if (error) {
        button.disabled = false;
        this.#setStatus("撤销其他会话失败，请稍后重试。");
        return;
      }
      await this.#loadSessions(signal);
    } catch {
      if (signal.aborted) return;
      button.disabled = false;
      this.#setStatus("网络异常，撤销其他会话失败。");
    }
  }

  async #revokeSession(button: HTMLButtonElement, token: string, signal: AbortSignal) {
    button.disabled = true;
    this.#setStatus("");
    try {
      const { error } = await authClient.revokeSession({ token });
      if (signal.aborted) return;
      if (error) {
        button.disabled = false;
        this.#setStatus("撤销会话失败，请稍后重试。");
        return;
      }
      await this.#loadSessions(signal);
    } catch {
      if (signal.aborted) return;
      button.disabled = false;
      this.#setStatus("网络异常，撤销会话失败。");
    }
  }
}

customElements.define("account-workspace", AccountWorkspace);
