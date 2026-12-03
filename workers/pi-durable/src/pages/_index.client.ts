import {
  apiClient,
  ApiError,
  UnauthorizedError,
  type CreateCredentialInput,
  type ProjectListItem,
  type ProviderCatalogItem,
  type UserCredential,
  type UserMcpServer,
  type UserProfile,
} from "@/client/api.ts";
import { AUTH_ORIGIN, formatDateTime, parseAvatarUrl } from "@/client/config.ts";

class WorkspaceHome extends HTMLElement {
  #controller?: AbortController;
  #oauthAbort: AbortController | undefined;
  #providers: readonly ProviderCatalogItem[] = [];
  #credentials: UserCredential[] = [];
  #mcpServers: UserMcpServer[] = [];
  #projects: ProjectListItem[] = [];
  #editingCredentialId: string | null = null;
  #deletingCredentialId: string | null = null;
  #editingMcpServerId: string | null = null;
  #deletingMcpServerId: string | null = null;
  #menuCredentialId: string | null = null;
  #menuMcpServerId: string | null = null;
  #credentialMenuTrigger: HTMLButtonElement | null = null;
  #mcpMenuTrigger: HTMLButtonElement | null = null;
  #pointerMenuTrigger: HTMLButtonElement | null = null;
  #enterMenuOnOpen = new WeakSet<HTMLElement>();
  #busyMcpLabels = new Map<string, string>();
  #createOAuthReady = false;

  get #credentialMenu() {
    return this.querySelector<HTMLElement>("[data-credential-menu]");
  }
  get #mcpMenu() {
    return this.querySelector<HTMLElement>("[data-mcp-menu]");
  }

  get #globalStatus() {
    return document.querySelector<HTMLElement>("[data-global-status]");
  }
  get #projectsStatus() {
    return this.querySelector<HTMLElement>("[data-projects-status]");
  }
  get #credentialsStatus() {
    return this.querySelector<HTMLElement>("[data-credentials-status]");
  }
  get #mcpStatus() {
    return this.querySelector<HTMLElement>("[data-mcp-status]");
  }
  get #mcpList() {
    return this.querySelector<HTMLUListElement>("[data-mcp-list]");
  }
  get #mcpTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-mcp-template]");
  }
  get #mcpDialog() {
    return this.querySelector<HTMLDialogElement>("[data-mcp-server-dialog]");
  }
  get #mcpDialogTitle() {
    return this.querySelector<HTMLElement>("[data-mcp-dialog-title]");
  }
  get #mcpForm() {
    return this.querySelector<HTMLFormElement>("[data-mcp-server-form]");
  }
  get #mcpAdvanced() {
    return this.querySelector<HTMLDetailsElement>("[data-mcp-advanced]");
  }
  get #mcpHeadersHint() {
    return this.querySelector<HTMLElement>("[data-mcp-headers-hint]");
  }
  get #mcpClearHeadersWrap() {
    return this.querySelector<HTMLElement>("[data-mcp-clear-headers-wrap]");
  }
  get #mcpHeadersRows() {
    return this.querySelector<HTMLElement>("[data-mcp-headers-rows]");
  }
  get #mcpHeaderRowTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-mcp-header-row-template]");
  }
  get #mcpFormError() {
    return this.querySelector<HTMLElement>("[data-mcp-form-error]");
  }
  get #mcpFormSubmit() {
    return this.querySelector<HTMLButtonElement>("[data-mcp-form-submit]");
  }
  get #deleteMcpDialog() {
    return this.querySelector<HTMLDialogElement>("[data-delete-mcp-dialog]");
  }
  get #deleteMcpCopy() {
    return this.querySelector<HTMLElement>("[data-delete-mcp-copy]");
  }
  get #projectList() {
    return this.querySelector<HTMLUListElement>("[data-project-list]");
  }
  get #projectTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-project-template]");
  }
  get #credentialList() {
    return this.querySelector<HTMLUListElement>("[data-credential-list]");
  }
  get #credentialTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-credential-template]");
  }
  get #providerSelect() {
    return this.querySelector("#cred-provider") as HTMLSelectElement | null;
  }
  get #createAuthModeField() {
    return this.querySelector<HTMLFieldSetElement>("[data-create-auth-mode-field]");
  }
  get #createApiKeyRadio() {
    return this.querySelector<HTMLInputElement>("#cred-auth-api-key");
  }
  get #createOAuthRadio() {
    return this.querySelector<HTMLInputElement>("#cred-auth-oauth");
  }
  get #createApiKeyField() {
    return this.querySelector<HTMLElement>("[data-create-api-key-field]");
  }
  get #createApiKeyInput() {
    return this.querySelector<HTMLInputElement>("#cred-key");
  }
  get #createOAuthSection() {
    return this.querySelector<HTMLElement>("[data-create-oauth-section]");
  }
  get #createCredSubmit() {
    return this.querySelector<HTMLButtonElement>("[data-create-cred-submit]");
  }
  get #createProjectDialog() {
    return this.querySelector<HTMLDialogElement>("[data-create-project-dialog]");
  }
  get #createProjectForm() {
    return this.querySelector<HTMLFormElement>("[data-create-project-form]");
  }
  get #createProjectError() {
    return this.querySelector<HTMLElement>("[data-create-project-error]");
  }
  get #createCredentialDialog() {
    return this.querySelector<HTMLDialogElement>("[data-create-credential-dialog]");
  }
  get #createCredentialForm() {
    return this.querySelector<HTMLFormElement>("[data-create-credential-form]");
  }
  get #createCredentialError() {
    return this.querySelector<HTMLElement>("[data-create-cred-error]");
  }
  get #createOAuthLink() {
    return this.querySelector<HTMLAnchorElement>("[data-create-oauth-link]");
  }
  get #createOAuthStatus() {
    return this.querySelector<HTMLElement>("[data-create-oauth-status]");
  }
  get #createOAuthCallbackInput() {
    return this.querySelector<HTMLInputElement>("#create-oauth-callback");
  }
  get #editDialog() {
    return this.querySelector<HTMLDialogElement>("[data-edit-credential-dialog]");
  }
  get #editForm() {
    return this.querySelector<HTMLFormElement>("[data-edit-credential-form]");
  }
  get #editError() {
    return this.querySelector<HTMLElement>("[data-edit-error]");
  }
  get #deleteDialog() {
    return this.querySelector<HTMLDialogElement>("[data-delete-credential-dialog]");
  }
  get #deleteCopy() {
    return this.querySelector<HTMLElement>("[data-delete-cred-copy]");
  }

  connectedCallback() {
    this.#controller?.abort();
    this.#controller = new AbortController();
    const { signal } = this.#controller;

    this.#createProjectForm?.addEventListener(
      "submit",
      (event) => void this.#onCreateProject(event),
      { signal },
    );
    this.#createCredentialForm?.addEventListener(
      "submit",
      (event) => void this.#onCreateCredential(event),
      { signal },
    );
    this.#providerSelect?.addEventListener(
      "change",
      () => {
        this.#abortOAuthFlow();
        this.#syncCreateCredentialMode();
      },
      { signal },
    );
    this.#createAuthModeField?.addEventListener(
      "change",
      () => {
        this.#abortOAuthFlow();
        this.#syncCreateCredentialMode();
      },
      { signal },
    );
    this.#createProjectDialog?.addEventListener(
      "toggle",
      (event) => {
        if (this.#createProjectError) {
          this.#createProjectError.hidden = true;
          this.#createProjectError.textContent = "";
        }
        if ((event as ToggleEvent).newState === "open") {
          this.#createProjectForm?.querySelector<HTMLInputElement>("#new-project-name")?.focus();
        }
      },
      { signal },
    );
    this.#createCredentialDialog?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed") {
          this.#abortOAuthFlow();
          this.#createOAuthReady = false;
          this.#resetCreateOAuthPanel();
          if (this.#createApiKeyRadio) this.#createApiKeyRadio.checked = true;
          this.#syncCreateCredentialMode();
          return;
        }
        if (this.#createCredentialError) {
          this.#createCredentialError.hidden = true;
          this.#createCredentialError.textContent = "";
        }
        this.#createOAuthReady = false;
        this.#resetCreateOAuthPanel();
        this.#syncCreateCredentialMode();
        this.#createCredentialForm?.querySelector<HTMLInputElement>("#cred-name")?.focus();
      },
      { signal },
    );
    this.#editForm?.addEventListener("submit", (event) => void this.#onSaveCredential(event), {
      signal,
    });
    this.#editDialog?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed") {
          this.#editingCredentialId = null;
        }
      },
      { signal },
    );
    this.#deleteDialog?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed") {
          this.#deletingCredentialId = null;
        }
      },
      { signal },
    );
    this.#mcpForm?.addEventListener("submit", (event) => void this.#onSubmitMcpServer(event), {
      signal,
    });
    this.#mcpDialog?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed") {
          this.#editingMcpServerId = null;
        }
      },
      { signal },
    );
    this.#deleteMcpDialog?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed") {
          this.#deletingMcpServerId = null;
        }
      },
      { signal },
    );
    this.#setupActionMenu(this.#credentialMenu, "credential", signal);
    this.#setupActionMenu(this.#mcpMenu, "mcp", signal);
    this.addEventListener("pointerdown", (event) => this.#onPointerDown(event), { signal });
    this.addEventListener("keydown", (event) => this.#onKeyDown(event), { signal });
    document.addEventListener("focusin", (event) => this.#onDocumentFocusIn(event), { signal });
    this.addEventListener("click", (event) => void this.#onClick(event), { signal });

    void this.#load(signal);
  }

  #menuVisibleItems(group: HTMLElement): HTMLButtonElement[] {
    return [...group.querySelectorAll<HTMLButtonElement>("button")].filter(
      (item) =>
        item.closest("[focusgroup]") === group &&
        !item.hidden &&
        !item.disabled &&
        item.getAttribute("aria-disabled") !== "true",
    );
  }

  #setupActionMenu(menu: HTMLElement | null, kind: "credential" | "mcp", signal: AbortSignal) {
    if (!menu) return;
    const group = menu.querySelector<HTMLElement>('[focusgroup~="menu"]');
    const hasNativeFocusGroup = "focusGroup" in HTMLElement.prototype;
    const canHover = matchMedia("(hover: hover)");

    if (group) {
      if (!hasNativeFocusGroup) {
        group.setAttribute("role", "menu");
        for (const item of group.querySelectorAll<HTMLButtonElement>("button:not([role])")) {
          item.setAttribute("role", "menuitem");
        }
      }
      group.addEventListener(
        "keydown",
        (event) => {
          if (event.key === "Tab") {
            menu.hidePopover();
            return;
          }
          const handlesArrows =
            !hasNativeFocusGroup && (event.key === "ArrowDown" || event.key === "ArrowUp");
          const handlesEdge = event.key === "Home" || event.key === "End";
          if (!handlesArrows && !handlesEdge) return;

          const items = this.#menuVisibleItems(group);
          if (items.length === 0) return;
          const current = items.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : current < 0
                  ? 0
                  : (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
          event.preventDefault();
          event.stopImmediatePropagation();
          items[next]?.focus({ preventScroll: true });
        },
        { capture: true, signal },
      );
      group.addEventListener(
        "pointermove",
        (event) => {
          if (!canHover.matches || !(event.target instanceof Element)) return;
          const item = event.target.closest<HTMLButtonElement>("button.action-menu-item");
          if (!item || item.disabled || item.hidden || document.activeElement === item) return;
          item.focus({ preventScroll: true });
        },
        { signal },
      );
    }

    menu.addEventListener(
      "toggle",
      (event) => {
        const isOpen = (event as ToggleEvent).newState === "open";
        const trigger = kind === "credential" ? this.#credentialMenuTrigger : this.#mcpMenuTrigger;
        if (isOpen) {
          trigger?.setAttribute("aria-expanded", "true");
          if (trigger && !CSS.supports("position-area", "block-end")) {
            this.#positionActionMenuFallback(menu, trigger);
          }
          if (this.#enterMenuOnOpen.delete(menu) && group) {
            this.#menuVisibleItems(group)[0]?.focus({ preventScroll: true });
          }
          return;
        }

        trigger?.setAttribute("aria-expanded", "false");
        trigger?.style.removeProperty("anchor-name");
        menu.style.removeProperty("position-anchor");
        menu.style.removeProperty("left");
        menu.style.removeProperty("top");
        if (kind === "credential") {
          this.#credentialMenuTrigger = null;
          this.#menuCredentialId = null;
        } else {
          this.#mcpMenuTrigger = null;
          this.#menuMcpServerId = null;
        }
      },
      { signal },
    );
  }

  #positionActionMenuFallback(menu: HTMLElement, trigger: HTMLElement) {
    const rect = trigger.getBoundingClientRect();
    const gap = 4;
    const pad = 8;
    const menuWidth = menu.offsetWidth || 140;
    const menuHeight = menu.offsetHeight || 120;
    const left = Math.max(
      pad,
      Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - pad),
    );
    const fitsBelow = rect.bottom + gap + menuHeight <= window.innerHeight - pad;
    const top = fitsBelow ? rect.bottom + gap : Math.max(pad, rect.top - gap - menuHeight);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  #openActionMenu(
    menu: HTMLElement | null,
    kind: "credential" | "mcp",
    trigger: HTMLButtonElement,
    targetId: string,
    enterMenu: boolean,
  ) {
    if (!menu) return;
    const currentTrigger =
      kind === "credential" ? this.#credentialMenuTrigger : this.#mcpMenuTrigger;
    if (menu.matches(":popover-open") && currentTrigger === trigger) {
      if (enterMenu) {
        const group = menu.querySelector<HTMLElement>('[focusgroup~="menu"]');
        if (group) this.#menuVisibleItems(group)[0]?.focus({ preventScroll: true });
        return;
      }
      menu.hidePopover();
      return;
    }

    if (menu.matches(":popover-open")) {
      currentTrigger?.setAttribute("aria-expanded", "false");
      currentTrigger?.style.removeProperty("anchor-name");
      menu.hidePopover();
    }

    if (kind === "credential") {
      this.#credentialMenuTrigger = trigger;
      this.#menuCredentialId = targetId;
    } else {
      this.#mcpMenuTrigger = trigger;
      this.#menuMcpServerId = targetId;
    }

    if (enterMenu) {
      this.#enterMenuOnOpen.add(menu);
    } else {
      this.#enterMenuOnOpen.delete(menu);
    }

    if (CSS.supports("position-area", "block-end") && !("source" in ToggleEvent.prototype)) {
      const anchorName = kind === "credential" ? "--cred-menu-anchor" : "--mcp-menu-anchor";
      trigger.style.setProperty("anchor-name", anchorName);
      menu.style.setProperty("position-anchor", anchorName);
    }

    (menu.showPopover as (options?: { source?: HTMLElement }) => void)({ source: trigger });
  }

  #onPointerDown(event: PointerEvent) {
    if (!(event.target instanceof Element)) return;
    const trigger = event.target.closest<HTMLButtonElement>(
      'button[data-action="open-credential-menu"], button[data-action="open-mcp-menu"]',
    );
    this.#pointerMenuTrigger = trigger;
  }

  #onKeyDown(event: KeyboardEvent) {
    if (event.key !== "ArrowDown" || !(event.target instanceof Element)) return;
    const trigger = event.target.closest<HTMLButtonElement>(
      'button[data-action="open-credential-menu"], button[data-action="open-mcp-menu"]',
    );
    if (!trigger) return;
    event.preventDefault();
    if (trigger.dataset.action === "open-credential-menu") {
      this.#openCredentialMenu(trigger, true);
    } else if (trigger.dataset.action === "open-mcp-menu") {
      this.#openMcpMenu(trigger, true);
    }
  }

  #onDocumentFocusIn(event: FocusEvent) {
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (
      this.#credentialMenu?.matches(":popover-open") &&
      !this.#credentialMenu.contains(target) &&
      target !== this.#credentialMenuTrigger
    ) {
      this.#credentialMenu.hidePopover();
    }
    if (
      this.#mcpMenu?.matches(":popover-open") &&
      !this.#mcpMenu.contains(target) &&
      target !== this.#mcpMenuTrigger
    ) {
      this.#mcpMenu.hidePopover();
    }
  }

  #openCredentialMenu(trigger: HTMLButtonElement, enterMenu: boolean) {
    const id = trigger.dataset.credentialId;
    const cred = this.#credentials.find((item) => item.id === id);
    const menu = this.#credentialMenu;
    if (!cred || !menu) return;

    const editItem = menu.querySelector<HTMLButtonElement>("[data-menu-cred-edit]");
    const sep = menu.querySelector<HTMLElement>("[data-menu-cred-sep]");
    const isOAuth = cred.authType === "oauth";
    if (editItem) editItem.hidden = isOAuth;
    if (sep) sep.hidden = isOAuth;

    this.#openActionMenu(menu, "credential", trigger, cred.id, enterMenu);
  }

  #openMcpMenu(trigger: HTMLButtonElement, enterMenu: boolean) {
    const id = trigger.dataset.mcpServerId;
    const server = this.#mcpServers.find((item) => item.id === id);
    const menu = this.#mcpMenu;
    if (!server || !menu) return;

    const busy = this.#busyMcpLabels.has(server.id);
    const syncItem = menu.querySelector<HTMLButtonElement>("[data-menu-mcp-sync]");
    const reauthItem = menu.querySelector<HTMLButtonElement>("[data-menu-mcp-reauth]");
    const disconnectItem = menu.querySelector<HTMLButtonElement>("[data-menu-mcp-disconnect]");

    if (syncItem) {
      syncItem.disabled = busy;
    }
    if (reauthItem) {
      reauthItem.hidden = !(server.usesOAuth && server.oauthConnected);
      reauthItem.disabled = busy;
    }
    if (disconnectItem) {
      disconnectItem.hidden = !server.oauthConnected;
      disconnectItem.disabled = busy;
    }

    this.#openActionMenu(menu, "mcp", trigger, server.id, enterMenu);
  }

  disconnectedCallback() {
    this.#abortOAuthFlow();
    this.#controller?.abort();
  }

  #abortOAuthFlow() {
    this.#oauthAbort?.abort();
    this.#oauthAbort = undefined;
  }

  #resetCreateOAuthPanel() {
    if (this.#createOAuthLink) {
      this.#createOAuthLink.href = "#";
      this.#createOAuthLink.hidden = true;
    }
    if (this.#createOAuthStatus) this.#createOAuthStatus.textContent = "";
    if (this.#createOAuthCallbackInput) {
      this.#createOAuthCallbackInput.value = "";
      this.#createOAuthCallbackInput.required = false;
    }
  }

  #selectedProvider(): ProviderCatalogItem | undefined {
    const id = this.#providerSelect?.value;
    return this.#providers.find((provider) => provider.id === id);
  }

  #isCreateOAuthSelected(): boolean {
    const authTypes = this.#selectedProvider()?.authTypes ?? [];
    if (!authTypes.includes("oauth")) return false;
    if (!authTypes.includes("api_key")) return true;
    return this.#createOAuthRadio?.checked ?? false;
  }

  #syncCreateCredentialMode() {
    const authTypes = this.#selectedProvider()?.authTypes ?? [];
    const supportsBoth = authTypes.includes("api_key") && authTypes.includes("oauth");
    if (this.#createAuthModeField) {
      this.#createAuthModeField.hidden = !supportsBoth;
    }
    if (!supportsBoth && this.#createApiKeyRadio) {
      this.#createApiKeyRadio.checked = authTypes.includes("api_key");
    }

    const isOAuth = this.#isCreateOAuthSelected();

    if (this.#createApiKeyField) this.#createApiKeyField.hidden = isOAuth;
    if (this.#createApiKeyInput) {
      this.#createApiKeyInput.required = !isOAuth;
      if (isOAuth) this.#createApiKeyInput.value = "";
    }
    if (this.#createOAuthSection) this.#createOAuthSection.hidden = !isOAuth;
    if (this.#createOAuthCallbackInput) {
      this.#createOAuthCallbackInput.required = isOAuth;
    }
    if (!isOAuth) {
      this.#createOAuthReady = false;
      this.#resetCreateOAuthPanel();
    } else if (this.#createCredentialDialog?.matches(":popover-open") && !this.#createOAuthReady) {
      void this.#startChatGPTOAuthFlow();
    }
    if (this.#createCredSubmit) {
      this.#createCredSubmit.disabled = false;
      this.#createCredSubmit.textContent = isOAuth ? "完成授权并保存" : "保存凭证";
    }
    if (this.#createCredentialError) {
      this.#createCredentialError.hidden = true;
      this.#createCredentialError.textContent = "";
    }
  }

  async #startChatGPTOAuthFlow() {
    this.#abortOAuthFlow();
    const flowController = new AbortController();
    this.#oauthAbort = flowController;
    const { signal } = flowController;

    if (this.#createCredentialError) {
      this.#createCredentialError.hidden = true;
      this.#createCredentialError.textContent = "";
    }
    if (this.#createOAuthLink) {
      this.#createOAuthLink.href = "#";
      this.#createOAuthLink.hidden = true;
    }
    if (this.#createOAuthStatus) {
      this.#createOAuthStatus.textContent = "正在生成授权链接…";
    }

    try {
      const started = await apiClient.startOpenAIChatGPTAuth(signal);
      if (signal.aborted) return;

      if (this.#createOAuthLink) {
        this.#createOAuthLink.href = started.authorizationUrl;
        this.#createOAuthLink.hidden = false;
      }
      if (this.#createOAuthStatus) {
        this.#createOAuthStatus.textContent = `点击上方按钮完成 ChatGPT 授权后，请复制地址栏中的完整 URL 粘贴到下方。`;
      }
      this.#createOAuthReady = true;
    } catch (error) {
      if (
        signal.aborted ||
        error instanceof UnauthorizedError ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return;
      }
      if (this.#createOAuthStatus) this.#createOAuthStatus.textContent = "";
      if (this.#createCredentialError) {
        this.#createCredentialError.textContent =
          error instanceof ApiError || error instanceof Error
            ? error.message
            : "生成 ChatGPT 授权链接失败，请重试。";
        this.#createCredentialError.hidden = false;
      }
    }
  }

  #setGlobalStatus(message: string) {
    const el = this.#globalStatus;
    if (!el) return;
    el.textContent = message;
    el.hidden = message.length === 0;
  }

  #renderUserChip(user: UserProfile, signal: AbortSignal) {
    const link = document.querySelector<HTMLAnchorElement>("[data-account-link]");
    const fallback = document.querySelector<HTMLElement>("[data-chip-fallback]");
    const img = document.querySelector<HTMLImageElement>("[data-chip-image]");
    if (!link) return;

    const displayName = user.name || user.email;
    link.href = AUTH_ORIGIN;
    link.title = `${displayName} · 前往账户中心`;
    link.setAttribute("aria-label", `${displayName}，前往账户中心`);

    const initial = [...displayName.trim()][0]?.toUpperCase() ?? "?";
    if (fallback) {
      fallback.textContent = initial;
      fallback.hidden = false;
    }

    const safeAvatar = parseAvatarUrl(user.image);
    if (img && safeAvatar) {
      img.addEventListener(
        "load",
        () => {
          if (fallback) fallback.hidden = true;
          img.hidden = false;
        },
        { once: true, signal },
      );
      img.addEventListener(
        "error",
        () => {
          img.hidden = true;
          if (fallback) fallback.hidden = false;
        },
        { once: true, signal },
      );
      img.src = safeAvatar;
      if (img.complete && img.naturalWidth > 0) {
        if (fallback) fallback.hidden = true;
        img.hidden = false;
      }
    }
    link.hidden = false;
  }

  async #load(signal: AbortSignal) {
    try {
      const [me, providersRes, projectsRes, credsRes, mcpRes] = await Promise.all([
        apiClient.getMe(signal),
        apiClient.listProviders(signal),
        apiClient.listProjects(signal),
        apiClient.listCredentials(signal),
        apiClient.listMcpServers(signal),
      ]);
      if (signal.aborted) return;

      this.#providers = providersRes.providers;
      this.#projects = projectsRes.projects;
      this.#credentials = credsRes.credentials;
      this.#mcpServers = mcpRes.servers;

      this.#renderUserChip(me, signal);
      this.#renderProviderOptions();
      this.#renderProjects();
      this.#renderCredentials();
      this.#renderMcpServers();
      this.#consumeMcpOAuthNotice();
      this.#setGlobalStatus("");
      this.hidden = false;
    } catch (error) {
      if (signal.aborted || error instanceof UnauthorizedError) return;
      this.#setGlobalStatus(
        error instanceof ApiError ? error.message : "加载工作台失败，请刷新重试。",
      );
    }
  }

  #providerName(providerId: string): string {
    return this.#providers.find((p) => p.id === providerId)?.name ?? providerId;
  }

  #renderProviderOptions() {
    const select = this.#providerSelect;
    if (!select) return;
    const options = this.#providers.map((provider) => {
      const option = document.createElement("option");
      option.value = provider.id;
      option.textContent = provider.name;
      return option;
    });
    select.replaceChildren(...options);
    this.#syncCreateCredentialMode();
  }

  #renderProjects() {
    const list = this.#projectList;
    const template = this.#projectTemplate;
    if (!list || !template) return;

    const nodes = this.#projects.map((project) => {
      const fragment = template.content.cloneNode(true) as DocumentFragment;
      const chatHref = `/project?id=${encodeURIComponent(project.id)}`;
      const settingsHref = `/project/settings?id=${encodeURIComponent(project.id)}`;

      const openLink = fragment.querySelector<HTMLAnchorElement>("[data-open-link]");
      const settingsLink = fragment.querySelector<HTMLAnchorElement>("[data-settings-link]");
      const roleBadge = fragment.querySelector<HTMLElement>("[data-role-badge]");
      const meta = fragment.querySelector<HTMLElement>("[data-project-meta]");

      if (openLink) {
        openLink.textContent = project.name;
        openLink.href = chatHref;
      }
      if (settingsLink) {
        settingsLink.href = settingsHref;
        settingsLink.setAttribute("aria-label", `项目设置：${project.name}`);
      }
      if (roleBadge) {
        const isOwner = project.role === "owner";
        roleBadge.textContent = isOwner ? "Owner" : "Member";
        if (!isOwner) roleBadge.classList.add("neutral");
      }
      if (meta) {
        meta.textContent = `更新于 ${formatDateTime(project.updated_at)}`;
      }
      return fragment;
    });

    list.replaceChildren(...nodes);
    if (this.#projectsStatus) {
      this.#projectsStatus.textContent =
        this.#projects.length === 0 ? "还没有项目，点击右上角 + 创建你的第一个对话空间。" : "";
    }
  }

  #renderCredentials() {
    const list = this.#credentialList;
    const template = this.#credentialTemplate;
    if (!list || !template) return;

    if (this.#credentialMenu?.matches(":popover-open")) {
      this.#credentialMenu.hidePopover();
    }

    const nodes = this.#credentials.map((cred) => {
      const fragment = template.content.cloneNode(true) as DocumentFragment;
      const nameEl = fragment.querySelector<HTMLElement>("[data-cred-name]");
      const providerEl = fragment.querySelector<HTMLElement>("[data-cred-provider]");
      const metaEl = fragment.querySelector<HTMLElement>("[data-cred-meta]");
      const moreBtn = fragment.querySelector<HTMLButtonElement>(
        'button[data-action="open-credential-menu"]',
      );

      if (nameEl) nameEl.textContent = cred.name;
      if (providerEl) providerEl.textContent = this.#providerName(cred.provider);
      if (metaEl) {
        metaEl.textContent = `${cred.hint} · 更新于 ${formatDateTime(cred.updatedAt)}`;
      }
      if (moreBtn) {
        moreBtn.dataset.credentialId = cred.id;
        moreBtn.setAttribute("aria-label", `模型凭证操作：${cred.name}`);
      }
      return fragment;
    });

    list.replaceChildren(...nodes);
    if (this.#credentialsStatus) {
      this.#credentialsStatus.textContent =
        this.#credentials.length === 0
          ? "尚未添加任何模型凭证，点击右上角 + 添加后即可在项目设置中授权使用。"
          : "";
    }
  }

  async #onCreateProject(event: SubmitEvent) {
    event.preventDefault();
    const form = this.#createProjectForm;
    if (!form) return;

    const formData = new FormData(form);
    const name = String(formData.get("name") ?? "").trim();
    if (!name) return;

    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (button) button.disabled = true;
    if (this.#createProjectError) this.#createProjectError.hidden = true;

    try {
      const { project } = await apiClient.createProject(name);
      this.#projects = [project, ...this.#projects];
      form.reset();
      this.#renderProjects();
      this.#createProjectDialog?.hidePopover();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      if (this.#createProjectError) {
        this.#createProjectError.textContent =
          error instanceof ApiError ? error.message : "创建项目失败，请稍后重试。";
        this.#createProjectError.hidden = false;
      }
    } finally {
      if (button) button.disabled = false;
    }
  }

  async #onCreateCredential(event: SubmitEvent) {
    event.preventDefault();
    const form = this.#createCredentialForm;
    if (!form) return;

    const formData = new FormData(form);
    const name = String(formData.get("name") ?? "").trim();
    const provider = String(formData.get("provider") ?? "");
    if (!name || !provider) return;

    const button = this.#createCredSubmit;
    if (this.#createCredentialError) {
      this.#createCredentialError.hidden = true;
      this.#createCredentialError.textContent = "";
    }

    if (this.#isCreateOAuthSelected()) {
      const callbackUrl = String(formData.get("callbackUrl") ?? "").trim();
      if (!callbackUrl) return;
      if (button) {
        button.disabled = true;
        button.textContent = "正在验证授权…";
      }
      try {
        const { credential } = await apiClient.completeOpenAIChatGPTAuth({
          callbackUrl,
          name,
        });
        this.#credentials = [credential, ...this.#credentials];
        this.#createOAuthReady = false;
        form.reset();
        this.#renderCredentials();
        this.#createCredentialDialog?.hidePopover();
      } catch (error) {
        if (error instanceof UnauthorizedError) return;
        if (this.#createCredentialError) {
          this.#createCredentialError.textContent =
            error instanceof ApiError ? error.message : "完成 ChatGPT 授权失败，请重试。";
          this.#createCredentialError.hidden = false;
        }
      } finally {
        if (button) {
          button.disabled = false;
          button.textContent = "完成授权并保存";
        }
      }
      return;
    }

    const apiKey = String(formData.get("apiKey") ?? "").trim();
    if (!apiKey) return;

    if (button) button.disabled = true;

    try {
      const { credential } = await apiClient.createCredential({
        name,
        provider: provider as CreateCredentialInput["provider"],
        apiKey,
      });
      this.#credentials = [credential, ...this.#credentials];
      form.reset();
      this.#renderCredentials();
      this.#createCredentialDialog?.hidePopover();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      if (this.#createCredentialError) {
        this.#createCredentialError.textContent =
          error instanceof ApiError ? error.message : "保存凭证失败，请稍后重试。";
        this.#createCredentialError.hidden = false;
      }
    } finally {
      if (button) button.disabled = false;
    }
  }

  async #onClick(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>("button[data-action]");
    if (!button) return;

    switch (button.dataset.action) {
      case "open-credential-menu": {
        const fromKeyboard = this.#pointerMenuTrigger !== button;
        this.#pointerMenuTrigger = null;
        this.#openCredentialMenu(button, fromKeyboard);
        break;
      }
      case "open-mcp-menu": {
        const fromKeyboard = this.#pointerMenuTrigger !== button;
        this.#pointerMenuTrigger = null;
        this.#openMcpMenu(button, fromKeyboard);
        break;
      }
      case "edit-credential": {
        const id = button.dataset.credentialId ?? this.#menuCredentialId ?? undefined;
        this.#credentialMenu?.hidePopover();
        const cred = this.#credentials.find((item) => item.id === id);
        if (!cred || cred.authType === "oauth" || !this.#editDialog || !this.#editForm) return;
        this.#editingCredentialId = cred.id;
        const nameInput = this.#editForm.querySelector<HTMLInputElement>("#edit-cred-name");
        const keyInput = this.#editForm.querySelector<HTMLInputElement>("#edit-cred-key");
        if (nameInput) nameInput.value = cred.name;
        if (keyInput) keyInput.value = "";
        if (this.#editError) {
          this.#editError.hidden = true;
          this.#editError.textContent = "";
        }
        this.#editDialog.showPopover();
        nameInput?.focus();
        break;
      }
      case "delete-credential": {
        const id = button.dataset.credentialId ?? this.#menuCredentialId ?? undefined;
        this.#credentialMenu?.hidePopover();
        const cred = this.#credentials.find((item) => item.id === id);
        if (!cred || !this.#deleteDialog) return;
        this.#deletingCredentialId = cred.id;
        if (this.#deleteCopy) {
          this.#deleteCopy.textContent = `确认删除「${cred.name}」(${cred.hint})？所有已授权使用该凭证的项目将自动解绑，且操作不可撤销。`;
        }
        this.#deleteDialog.showPopover();
        break;
      }
      case "confirm-delete-credential": {
        const id = this.#deletingCredentialId;
        if (!id) return;
        button.disabled = true;
        try {
          await apiClient.deleteCredential(id);
          this.#credentials = this.#credentials.filter((item) => item.id !== id);
          this.#renderCredentials();
          this.#deleteDialog?.hidePopover();
        } catch (error) {
          if (error instanceof UnauthorizedError) return;
          this.#deleteDialog?.hidePopover();
          if (this.#credentialsStatus) {
            this.#credentialsStatus.textContent =
              error instanceof ApiError ? error.message : "删除凭证失败，请稍后重试。";
          }
        } finally {
          button.disabled = false;
        }
        break;
      }
      case "open-create-mcp": {
        this.#openMcpDialog(null);
        break;
      }
      case "edit-mcp": {
        const id = button.dataset.mcpServerId ?? this.#menuMcpServerId ?? undefined;
        this.#mcpMenu?.hidePopover();
        const server = this.#mcpServers.find((item) => item.id === id);
        if (!server) return;
        this.#openMcpDialog(server);
        break;
      }
      case "add-mcp-header-row": {
        this.#appendMcpHeaderRow();
        break;
      }
      case "remove-mcp-header-row": {
        button.closest("[data-mcp-header-row]")?.remove();
        break;
      }
      case "oauth-mcp": {
        const id = button.dataset.mcpServerId ?? this.#menuMcpServerId ?? undefined;
        const trigger = this.#mcpMenuTrigger;
        const fromMenu = this.#mcpMenu?.contains(button) ?? false;
        if (fromMenu) {
          this.#mcpMenu?.hidePopover();
          trigger?.focus({ preventScroll: true });
        }
        if (!id || this.#busyMcpLabels.has(id)) return;
        this.#busyMcpLabels.set(id, "授权中…");
        this.#renderMcpServers();
        if (this.#mcpStatus) this.#mcpStatus.textContent = "正在发起 OAuth 2.1 授权…";
        try {
          const started = await apiClient.startMcpOAuth(id);
          if (started.authorized && started.server) {
            this.#mcpServers = this.#mcpServers.map((item) =>
              item.id === id ? started.server! : item,
            );
            this.#busyMcpLabels.delete(id);
            this.#renderMcpServers();
            if (this.#mcpStatus) this.#mcpStatus.textContent = "OAuth 令牌已刷新并完成同步。";
          } else if (started.authorizationUrl) {
            location.assign(started.authorizationUrl);
            return;
          }
        } catch (error) {
          if (error instanceof UnauthorizedError) return;
          if (this.#mcpStatus) {
            this.#mcpStatus.textContent =
              error instanceof ApiError ? error.message : "启动 OAuth 授权失败。";
          }
        } finally {
          if (this.#busyMcpLabels.delete(id)) {
            this.#renderMcpServers();
          }
        }
        break;
      }
      case "disconnect-oauth-mcp": {
        const id = button.dataset.mcpServerId ?? this.#menuMcpServerId ?? undefined;
        const trigger = this.#mcpMenuTrigger;
        this.#mcpMenu?.hidePopover();
        trigger?.focus({ preventScroll: true });
        if (!id || this.#busyMcpLabels.has(id)) return;
        this.#busyMcpLabels.set(id, "正在退出授权…");
        this.#renderMcpServers();
        try {
          const { server } = await apiClient.disconnectMcpOAuth(id);
          this.#mcpServers = this.#mcpServers.map((item) => (item.id === id ? server : item));
          this.#busyMcpLabels.delete(id);
          this.#renderMcpServers();
          if (this.#mcpStatus) {
            this.#mcpStatus.textContent = `已清除「${server.name}」的 OAuth 授权状态。`;
          }
        } catch (error) {
          if (error instanceof UnauthorizedError) return;
          if (this.#mcpStatus) {
            this.#mcpStatus.textContent =
              error instanceof ApiError ? error.message : "清除 OAuth 授权失败。";
          }
        } finally {
          if (this.#busyMcpLabels.delete(id)) {
            this.#renderMcpServers();
          }
        }
        break;
      }
      case "sync-mcp": {
        const id = button.dataset.mcpServerId ?? this.#menuMcpServerId ?? undefined;
        const trigger = this.#mcpMenuTrigger;
        this.#mcpMenu?.hidePopover();
        trigger?.focus({ preventScroll: true });
        if (!id || this.#busyMcpLabels.has(id)) return;
        this.#busyMcpLabels.set(id, "同步中…");
        this.#renderMcpServers();
        if (this.#mcpStatus) this.#mcpStatus.textContent = "";
        try {
          const { server } = await apiClient.syncMcpServer(id);
          this.#mcpServers = this.#mcpServers.map((item) => (item.id === id ? server : item));
          this.#busyMcpLabels.delete(id);
          this.#renderMcpServers();
          if (this.#mcpStatus) {
            this.#mcpStatus.textContent = `已同步「${server.name}」：共发现 ${server.toolCount} 个工具。`;
          }
        } catch (error) {
          if (error instanceof UnauthorizedError) return;
          try {
            const refreshed = await apiClient.listMcpServers();
            this.#mcpServers = refreshed.servers;
          } catch {
            // Ignore secondary refresh error.
          }
          if (this.#mcpStatus) {
            this.#mcpStatus.textContent =
              error instanceof ApiError ? error.message : "同步 MCP 工具列表失败。";
          }
        } finally {
          if (this.#busyMcpLabels.delete(id)) {
            this.#renderMcpServers();
          }
        }
        break;
      }
      case "delete-mcp": {
        const id = button.dataset.mcpServerId ?? this.#menuMcpServerId ?? undefined;
        this.#mcpMenu?.hidePopover();
        const server = this.#mcpServers.find((item) => item.id === id);
        if (!server || !this.#deleteMcpDialog) return;
        this.#deletingMcpServerId = server.id;
        if (this.#deleteMcpCopy) {
          this.#deleteMcpCopy.textContent = `确认删除 MCP 服务器「${server.name}」(${server.url})？所有已授权使用它的项目将自动移除该 MCP，且操作不可撤销。`;
        }
        this.#deleteMcpDialog.showPopover();
        break;
      }
      case "confirm-delete-mcp": {
        const id = this.#deletingMcpServerId;
        if (!id) return;
        button.disabled = true;
        try {
          await apiClient.deleteMcpServer(id);
          this.#mcpServers = this.#mcpServers.filter((item) => item.id !== id);
          this.#renderMcpServers();
          this.#deleteMcpDialog?.hidePopover();
        } catch (error) {
          if (error instanceof UnauthorizedError) return;
          this.#deleteMcpDialog?.hidePopover();
          if (this.#mcpStatus) {
            this.#mcpStatus.textContent =
              error instanceof ApiError ? error.message : "删除 MCP 服务器失败，请稍后重试。";
          }
        } finally {
          button.disabled = false;
        }
        break;
      }
    }
  }

  #consumeMcpOAuthNotice() {
    const params = new URLSearchParams(location.search);
    const oauthOk = params.get("mcpOAuth");
    const oauthError = params.get("mcpOAuthError");
    const syncError = params.get("mcpSyncError");
    if (!oauthOk && !oauthError && !syncError) return;

    if (this.#mcpStatus) {
      if (oauthError) {
        this.#mcpStatus.textContent = `MCP OAuth 授权失败：${oauthError}`;
      } else if (syncError) {
        this.#mcpStatus.textContent = `MCP OAuth 授权已完成，但同步工具列表失败：${syncError}`;
      } else {
        this.#mcpStatus.textContent = "MCP OAuth 授权成功，工具列表已同步。";
      }
    }

    params.delete("mcpOAuth");
    params.delete("mcpOAuthError");
    params.delete("mcpSyncError");
    const nextSearch = params.toString();
    const nextUrl = `${location.pathname}${nextSearch ? `?${nextSearch}` : ""}${location.hash}`;
    history.replaceState(null, "", nextUrl);
  }

  #renderMcpServers() {
    const list = this.#mcpList;
    const template = this.#mcpTemplate;
    if (!list || !template) return;

    if (this.#mcpMenu?.matches(":popover-open")) {
      this.#mcpMenu.hidePopover();
    }

    const nodes = this.#mcpServers.map((server) => {
      const fragment = template.content.cloneNode(true) as DocumentFragment;
      const nameEl = fragment.querySelector<HTMLElement>("[data-mcp-name]");
      const authBadge = fragment.querySelector<HTMLElement>("[data-mcp-auth-badge]");
      const toolsBadge = fragment.querySelector<HTMLElement>("[data-mcp-tools-badge]");
      const busyBadge = fragment.querySelector<HTMLElement>("[data-mcp-busy-badge]");
      const metaEl = fragment.querySelector<HTMLElement>("[data-mcp-meta]");
      const errorEl = fragment.querySelector<HTMLElement>("[data-mcp-error]");
      const detailsEl = fragment.querySelector<HTMLDetailsElement>("[data-mcp-tools-details]");
      const chipsEl = fragment.querySelector<HTMLUListElement>("[data-mcp-tool-chips]");
      const oauthCtaBtn = fragment.querySelector<HTMLButtonElement>(
        'button[data-action="oauth-mcp"]',
      );
      const moreBtn = fragment.querySelector<HTMLButtonElement>(
        'button[data-action="open-mcp-menu"]',
      );
      const busyLabel = this.#busyMcpLabels.get(server.id);

      if (nameEl) nameEl.textContent = server.name;
      if (authBadge) {
        if (server.oauthConnected) {
          authBadge.textContent = "OAuth 已授权";
          authBadge.classList.remove("neutral");
        } else if (server.authRequired) {
          authBadge.textContent = "待 OAuth 授权";
          authBadge.classList.add("neutral");
        } else if (!server.usesOAuth) {
          authBadge.textContent = `Header (${server.headers.length})`;
          authBadge.classList.add("neutral");
        } else if (server.headers.length > 0) {
          authBadge.textContent = `Header (${server.headers.length})`;
          authBadge.classList.add("neutral");
        } else {
          authBadge.textContent = "Streamable HTTP";
          authBadge.classList.add("neutral");
        }
      }
      if (toolsBadge) {
        toolsBadge.hidden = server.toolsSyncedAt === null || busyLabel !== undefined;
        toolsBadge.textContent = `${server.toolCount} 个工具`;
      }
      if (busyBadge) {
        busyBadge.hidden = busyLabel === undefined;
        busyBadge.textContent = busyLabel ?? "";
      }
      if (metaEl) {
        const parts = [server.url];
        if (server.description) parts.push(server.description);
        if (server.headers.length > 0) {
          parts.push(server.headers.map((h) => `${h.key}: ${h.maskedValue}`).join(", "));
        }
        if (server.toolsSyncedAt !== null) {
          parts.push(`同步于 ${formatDateTime(server.toolsSyncedAt)}`);
        } else if (server.authRequired && !server.oauthConnected) {
          parts.push("请点击「OAuth 授权」完成连接");
        }
        metaEl.textContent = parts.join(" · ");
      }
      if (errorEl) {
        errorEl.hidden = !server.lastError;
        errorEl.textContent = server.lastError ? `最近连接提示：${server.lastError}` : "";
      }
      if (detailsEl && chipsEl) {
        detailsEl.hidden = server.toolNames.length === 0;
        if (server.toolNames.length > 0) {
          const chips = server.toolNames.map((name) => {
            const li = document.createElement("li");
            const code = document.createElement("code");
            code.textContent = name;
            li.appendChild(code);
            return li;
          });
          chipsEl.replaceChildren(...chips);
        }
      }
      const needsOAuthCta =
        server.usesOAuth &&
        !server.oauthConnected &&
        (server.authRequired || server.toolsSyncedAt === null);
      if (oauthCtaBtn) {
        oauthCtaBtn.hidden = !needsOAuthCta;
        oauthCtaBtn.disabled = busyLabel !== undefined;
        oauthCtaBtn.textContent = busyLabel ?? "OAuth 授权";
        oauthCtaBtn.dataset.mcpServerId = server.id;
      }
      if (moreBtn) {
        moreBtn.dataset.mcpServerId = server.id;
        moreBtn.setAttribute("aria-label", `MCP 服务器操作：${server.name}`);
      }

      return fragment;
    });

    list.replaceChildren(...nodes);
    if (this.#mcpStatus && this.#mcpServers.length === 0 && !this.#mcpStatus.textContent) {
      this.#mcpStatus.textContent = "还没有添加任何远程 MCP 服务器，点击右上角 + 添加。";
    } else if (
      this.#mcpStatus &&
      this.#mcpServers.length > 0 &&
      this.#mcpStatus.textContent === "还没有添加任何远程 MCP 服务器，点击右上角 + 添加。"
    ) {
      this.#mcpStatus.textContent = "";
    }
  }

  #appendMcpHeaderRow(key = "", value = "") {
    const rows = this.#mcpHeadersRows;
    const template = this.#mcpHeaderRowTemplate;
    if (!rows || !template) return;
    const fragment = template.content.cloneNode(true) as DocumentFragment;
    const keyInput = fragment.querySelector<HTMLInputElement>('input[name="headerKey"]');
    const valueInput = fragment.querySelector<HTMLInputElement>('input[name="headerValue"]');
    if (keyInput) keyInput.value = key;
    if (valueInput) valueInput.value = value;
    rows.appendChild(fragment);
  }

  #openMcpDialog(server: UserMcpServer | null) {
    const dialog = this.#mcpDialog;
    const form = this.#mcpForm;
    if (!dialog || !form) return;

    this.#editingMcpServerId = server?.id ?? null;
    form.reset();
    this.#mcpHeadersRows?.replaceChildren();

    if (this.#mcpDialogTitle) {
      this.#mcpDialogTitle.textContent = server
        ? `编辑 MCP 服务器 · ${server.name}`
        : "添加 MCP 服务器";
    }

    const nameInput = form.querySelector<HTMLInputElement>("#mcp-name");
    const urlInput = form.querySelector<HTMLInputElement>("#mcp-url");
    const descInput = form.querySelector<HTMLInputElement>("#mcp-description");
    const timeoutInput = form.querySelector<HTMLInputElement>("#mcp-timeout");
    const scopeInput = form.querySelector<HTMLInputElement>("#mcp-oauth-scope");
    const clientIdInput = form.querySelector<HTMLInputElement>("#mcp-oauth-client-id");
    const clientSecretInput = form.querySelector<HTMLInputElement>("#mcp-oauth-client-secret");
    const registrationSelect = form.querySelector(
      "#mcp-oauth-registration",
    ) as HTMLSelectElement | null;
    const metadataUrlInput = form.querySelector<HTMLInputElement>("#mcp-oauth-metadata-url");

    if (nameInput) nameInput.value = server?.name ?? "";
    if (urlInput) urlInput.value = server?.url ?? "";
    if (descInput) descInput.value = server?.description ?? "";
    if (timeoutInput) timeoutInput.value = server?.timeout ? String(server.timeout) : "";
    if (scopeInput) scopeInput.value = server?.oauth.scope ?? "";
    if (clientIdInput) clientIdInput.value = server?.oauth.clientId ?? "";
    if (clientSecretInput) {
      clientSecretInput.value = "";
      clientSecretInput.placeholder = server?.oauth.hasClientSecret
        ? "已配置（留空保持不变）"
        : "预注册机密客户端时填写";
    }
    if (registrationSelect) registrationSelect.value = server?.oauth.clientRegistration ?? "";
    if (metadataUrlInput) metadataUrlInput.value = server?.oauth.authServerMetadataUrl ?? "";

    const hasAdvanced = Boolean(
      server &&
      (server.headers.length > 0 ||
        server.timeout !== null ||
        server.oauth.scope ||
        server.oauth.clientId ||
        server.oauth.hasClientSecret ||
        server.oauth.clientRegistration ||
        server.oauth.authServerMetadataUrl),
    );
    if (this.#mcpAdvanced) {
      this.#mcpAdvanced.open = hasAdvanced;
    }

    if (this.#mcpHeadersHint) {
      this.#mcpHeadersHint.textContent =
        server && server.headers.length > 0
          ? `当前已配置请求头：${server.headers.map((h) => h.key).join(", ")}。留空表示保持原请求头不变；添加新行将整体替换。`
          : "例如 Authorization: Bearer ... 或 X-API-Key。";
    }
    if (this.#mcpClearHeadersWrap) {
      this.#mcpClearHeadersWrap.hidden = !(server && server.headers.length > 0);
    }

    if (this.#mcpFormError) {
      this.#mcpFormError.hidden = true;
      this.#mcpFormError.textContent = "";
    }

    dialog.showPopover();
    nameInput?.focus();
  }

  async #onSubmitMcpServer(event: SubmitEvent) {
    event.preventDefault();
    const form = this.#mcpForm;
    if (!form) return;

    const formData = new FormData(form);
    const name = String(formData.get("name") ?? "").trim();
    const url = String(formData.get("url") ?? "").trim();
    const description = String(formData.get("description") ?? "").trim();
    const timeoutRaw = String(formData.get("timeout") ?? "").trim();
    const oauthScope = String(formData.get("oauthScope") ?? "").trim();
    const oauthClientId = String(formData.get("oauthClientId") ?? "").trim();
    const oauthClientSecret = String(formData.get("oauthClientSecret") ?? "").trim();
    const oauthClientRegistration = String(formData.get("oauthClientRegistration") ?? "").trim();
    const oauthAuthServerMetadataUrl = String(
      formData.get("oauthAuthServerMetadataUrl") ?? "",
    ).trim();

    if (!name || !url) return;

    const headers: Record<string, string> = {};
    let headerRowCount = 0;
    if (this.#mcpHeadersRows) {
      for (const row of this.#mcpHeadersRows.querySelectorAll<HTMLElement>(
        "[data-mcp-header-row]",
      )) {
        const key =
          row.querySelector<HTMLInputElement>('input[name="headerKey"]')?.value.trim() ?? "";
        const value =
          row.querySelector<HTMLInputElement>('input[name="headerValue"]')?.value.trim() ?? "";
        if (key.length > 0 && value.length > 0) {
          headers[key] = value;
          headerRowCount++;
        } else if (key.length > 0 || value.length > 0) {
          if (this.#mcpFormError) {
            this.#mcpFormError.textContent = "每组自定义 Header 都需要同时填写名称和值。";
            this.#mcpFormError.hidden = false;
          }
          return;
        }
      }
    }

    let timeout: number | undefined;
    if (timeoutRaw.length > 0) {
      const parsedTimeout = Number(timeoutRaw);
      if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
        if (this.#mcpFormError) {
          this.#mcpFormError.textContent = "超时秒数必须为大于 0 的数字。";
          this.#mcpFormError.hidden = false;
        }
        return;
      }
      timeout = parsedTimeout;
    }

    const oauth: {
      clientId?: string;
      clientSecret?: string;
      scope?: string;
      clientRegistration?: "auto" | "dcr" | "cimd";
      authServerMetadataUrl?: string;
    } = {
      ...(oauthClientId ? { clientId: oauthClientId } : {}),
      ...(oauthClientSecret ? { clientSecret: oauthClientSecret } : {}),
      ...(oauthScope ? { scope: oauthScope } : {}),
      ...(oauthClientRegistration === "auto" ||
      oauthClientRegistration === "dcr" ||
      oauthClientRegistration === "cimd"
        ? { clientRegistration: oauthClientRegistration }
        : {}),
      ...(oauthAuthServerMetadataUrl ? { authServerMetadataUrl: oauthAuthServerMetadataUrl } : {}),
    };

    const config = {
      url,
      ...(description ? { description } : {}),
      ...(timeout === undefined ? {} : { timeout }),
      ...(headerRowCount > 0 ? { headers } : {}),
      ...(Object.keys(oauth).length > 0 ? { oauth } : {}),
    };

    const submitBtn = this.#mcpFormSubmit;
    const originalLabel = submitBtn?.textContent ?? "";
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "正在连接…";
    }
    if (this.#mcpFormError) {
      this.#mcpFormError.hidden = true;
      this.#mcpFormError.textContent = "";
    }

    const editingId = this.#editingMcpServerId;
    try {
      if (editingId === null) {
        const { server } = await apiClient.createMcpServer({ name, config });
        this.#mcpServers = [...this.#mcpServers, server].toSorted((a, b) =>
          a.name.localeCompare(b.name),
        );
        this.#renderMcpServers();

        if (server.authRequired && server.usesOAuth && !server.oauthConnected) {
          if (submitBtn) submitBtn.textContent = "正在跳转 OAuth 授权…";
          try {
            const started = await apiClient.startMcpOAuth(server.id);
            if (started.authorizationUrl) {
              location.assign(started.authorizationUrl);
              return;
            }
          } catch (oauthError) {
            this.#mcpDialog?.hidePopover();
            if (this.#mcpStatus) {
              this.#mcpStatus.textContent = `已保存「${server.name}」，但启动 OAuth 授权失败：${
                oauthError instanceof ApiError ? oauthError.message : "请点击「OAuth 授权」重试。"
              }`;
            }
            return;
          }
        }

        this.#mcpDialog?.hidePopover();
      } else {
        const clearHeaders = formData.get("clearHeaders") === "on";
        const { server } = await apiClient.updateMcpServer(editingId, {
          name,
          config,
          keepHeaders: headerRowCount === 0 && !clearHeaders,
          keepClientSecret: oauthClientSecret.length === 0,
        });
        this.#mcpServers = this.#mcpServers
          .map((item) => (item.id === editingId ? server : item))
          .toSorted((a, b) => a.name.localeCompare(b.name));
        this.#renderMcpServers();
        this.#mcpDialog?.hidePopover();
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      if (this.#mcpFormError) {
        this.#mcpFormError.textContent =
          error instanceof ApiError ? error.message : "保存 MCP 服务器失败，请重试。";
        this.#mcpFormError.hidden = false;
      }
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = originalLabel;
      }
    }
  }

  async #onSaveCredential(event: SubmitEvent) {
    event.preventDefault();
    const id = this.#editingCredentialId;
    const form = this.#editForm;
    if (!id || !form) return;

    const formData = new FormData(form);
    const name = String(formData.get("name") ?? "").trim();
    const apiKey = String(formData.get("apiKey") ?? "").trim();
    if (!name) return;

    const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    if (this.#editError) {
      this.#editError.hidden = true;
      this.#editError.textContent = "";
    }

    try {
      const payload = apiKey.length > 0 ? { name, apiKey } : { name };
      const { credential } = await apiClient.updateCredential(id, payload);
      this.#credentials = this.#credentials.map((item) => (item.id === id ? credential : item));
      this.#renderCredentials();
      this.#editDialog?.hidePopover();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      if (this.#editError) {
        this.#editError.textContent =
          error instanceof ApiError ? error.message : "更新凭证失败，请重试。";
        this.#editError.hidden = false;
      }
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }
}

if (!customElements.get("workspace-home")) {
  customElements.define("workspace-home", WorkspaceHome);
}
