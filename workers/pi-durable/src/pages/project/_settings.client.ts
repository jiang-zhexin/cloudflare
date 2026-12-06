import {
  apiClient,
  ApiError,
  UnauthorizedError,
  type BuiltinToolConfig,
  type BuiltinToolExposure,
  type ModelRef,
  type ProjectDetail,
  type ProviderCatalogItem,
  type UserCredential,
  type UserEnvHost,
  type UserMcpServer,
  type UserProfile,
} from "@/client/api.ts";
import {
  buildProjectUrl,
  formatDateTime,
  parseAvatarUrl,
  parseConversationIdParam,
} from "@/client/config.ts";
import {
  buildEnabledModelSet,
  clampThinkingLevelForLevels,
  decodeModelKey,
  encodeModelKey,
  findCatalogModel,
  formatContextWindow,
  getBoundProjectProviders,
  getModelThinkingLevels,
  isModelEnabledInSet,
  resolveDefaultProjectModel,
  type ProviderModelItem,
} from "@/client/models.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "@/shared/protocol.ts";

type ModelStatusFilter = "all" | "enabled" | "disabled";

interface FilteredProviderGroup {
  readonly provider: ProviderCatalogItem;
  readonly models: readonly ProviderModelItem[];
}

class ProjectSettings extends HTMLElement {
  #controller?: AbortController;
  #projectId = "";
  #me: UserProfile | null = null;
  #detail: ProjectDetail | null = null;
  #providers: readonly ProviderCatalogItem[] = [];
  #userCredentials: UserCredential[] = [];
  #userMcpServers: UserMcpServer[] = [];
  #userEnvHosts: UserEnvHost[] = [];
  #editingEnvGrantId: string | null = null;
  #envGrantMenuTrigger: HTMLButtonElement | null = null;
  #menuEnvGrantId: string | null = null;
  #pointerMenuTrigger: HTMLButtonElement | null = null;
  #enterMenuOnOpen = new WeakSet<HTMLElement>();

  #draftScopeMode: "unrestricted" | "scoped" = "unrestricted";
  #draftEnabledKeys = new Set<string>();
  #modelsSearchQuery = "";
  #modelsProviderFilter = "all";
  #modelsStatusFilter: ModelStatusFilter = "all";
  #savingModels = false;
  #modelsStatusNotice = "";
  #draftDefaultThinkingLevel: ThinkingLevel = "off";
  #savingDefaultThinking = false;
  #defaultThinkingStatusNotice = "";
  #draftBuiltinTools = new Map<string, BuiltinToolConfig>();
  #savingBuiltinTools = false;
  #builtinToolsStatusNotice = "";

  get #isOwner() {
    return this.#detail?.project.role === "owner";
  }
  get #globalStatus() {
    return document.querySelector<HTMLElement>("[data-global-status]");
  }
  get #pageTitle() {
    return document.querySelector<HTMLElement>("[data-page-title]");
  }
  get #backChatLink() {
    return document.querySelector<HTMLAnchorElement>("[data-back-chat]");
  }
  get #ownerNote() {
    return this.querySelector<HTMLElement>("[data-owner-note]");
  }
  get #renameForm() {
    return this.querySelector<HTMLFormElement>("[data-rename-form]");
  }
  get #renameStatus() {
    return this.querySelector<HTMLElement>("[data-rename-status]");
  }
  get #agentForm() {
    return this.querySelector<HTMLFormElement>("[data-agent-form]");
  }
  get #agentStatus() {
    return this.querySelector<HTMLElement>("[data-agent-status]");
  }
  get #systemPromptInput() {
    return this.querySelector<HTMLTextAreaElement>("#system-prompt-input");
  }
  get #modelsScopeBadge() {
    return this.querySelector<HTMLElement>("[data-models-scope-badge]");
  }
  get #defaultThinkingForm() {
    return this.querySelector<HTMLFormElement>("[data-default-thinking-form]");
  }
  get #defaultThinkingControl() {
    return this.querySelector<HTMLElement>("[data-default-thinking-control]");
  }
  get #defaultThinkingSlider() {
    return this.querySelector<HTMLInputElement>("[data-default-thinking-slider]");
  }
  get #defaultThinkingValue() {
    return this.querySelector<HTMLOutputElement>("[data-default-thinking-value]");
  }
  get #defaultThinkingTicks() {
    return this.querySelector<HTMLElement>("[data-default-thinking-ticks]");
  }
  get #defaultThinkingSaveBtn() {
    return this.querySelector<HTMLButtonElement>("[data-default-thinking-save]");
  }
  get #defaultThinkingStatus() {
    return this.querySelector<HTMLElement>("[data-default-thinking-status]");
  }
  get #defaultThinkingHint() {
    return this.querySelector<HTMLElement>("[data-default-thinking-hint]");
  }
  get #modelsEmptyState() {
    return this.querySelector<HTMLElement>("[data-models-empty-state]");
  }
  get #modelsPanel() {
    return this.querySelector<HTMLElement>("[data-models-panel]");
  }
  get #modelsSearchInput() {
    return this.querySelector<HTMLInputElement>("[data-models-search]");
  }
  get #modelsProviderTabs() {
    return this.querySelector<HTMLElement>("[data-models-provider-tabs]");
  }
  get #modelsFilterSummary() {
    return this.querySelector<HTMLElement>("[data-models-filter-summary]");
  }
  get #modelsList() {
    return this.querySelector<HTMLElement>("[data-models-list]");
  }
  get #modelsPreservedNote() {
    return this.querySelector<HTMLElement>("[data-models-preserved-note]");
  }
  get #modelsStatus() {
    return this.querySelector<HTMLElement>("[data-models-status]");
  }
  get #modelsSaveBtn() {
    return this.querySelector<HTMLButtonElement>('button[data-action="save-models"]');
  }
  get #modelsDiscardBtn() {
    return this.querySelector<HTMLButtonElement>('button[data-action="discard-models-changes"]');
  }
  get #modelFilterChipTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-model-filter-chip-template]");
  }
  get #modelGroupTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-model-group-template]");
  }
  get #modelItemTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-model-item-template]");
  }
  get #modelTagTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-model-tag-template]");
  }
  get #providerBindingsList() {
    return this.querySelector<HTMLUListElement>("[data-provider-bindings]");
  }
  get #providerBindingTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-provider-binding-template]");
  }
  get #builtinToolsForm() {
    return this.querySelector<HTMLFormElement>("[data-builtin-tools-form]");
  }
  get #builtinToolsList() {
    return this.querySelector<HTMLUListElement>("[data-builtin-tools-list]");
  }
  get #builtinToolTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-builtin-tool-template]");
  }
  get #builtinToolsStatus() {
    return this.querySelector<HTMLElement>("[data-builtin-tools-status]");
  }
  get #builtinToolsSaveBtn() {
    return this.querySelector<HTMLButtonElement>("[data-builtin-tools-save]");
  }
  get #builtinToolsDiscardBtn() {
    return this.querySelector<HTMLButtonElement>(
      'button[data-action="discard-builtin-tools-changes"]',
    );
  }
  get #credsStatus() {
    return this.querySelector<HTMLElement>("[data-creds-status]");
  }
  get #bindCredTrigger() {
    return this.querySelector<HTMLButtonElement>("[data-bind-cred-trigger]");
  }
  get #bindCredDialog() {
    return this.querySelector<HTMLDialogElement>("[data-bind-credential-dialog]");
  }
  get #bindCredForm() {
    return this.querySelector<HTMLFormElement>("[data-bind-credential-form]");
  }
  get #bindCredSelect() {
    return this.querySelector("#bind-cred-select") as HTMLSelectElement | null;
  }
  get #bindSelectField() {
    return this.querySelector<HTMLElement>("[data-bind-select-field]");
  }
  get #bindEmptyHint() {
    return this.querySelector<HTMLElement>("[data-bind-empty-hint]");
  }
  get #bindSubmitBtn() {
    return this.querySelector<HTMLButtonElement>("[data-bind-submit-btn]");
  }
  get #bindCredError() {
    return this.querySelector<HTMLElement>("[data-bind-cred-error]");
  }
  get #mcpGrantsList() {
    return this.querySelector<HTMLUListElement>("[data-mcp-grants]");
  }
  get #mcpGrantTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-mcp-grant-template]");
  }
  get #mcpGrantsStatus() {
    return this.querySelector<HTMLElement>("[data-mcp-grants-status]");
  }
  get #grantMcpDialog() {
    return this.querySelector<HTMLDialogElement>("[data-grant-mcp-dialog]");
  }
  get #grantMcpForm() {
    return this.querySelector<HTMLFormElement>("[data-grant-mcp-form]");
  }
  get #grantMcpSelect() {
    return this.querySelector("#grant-mcp-select") as HTMLSelectElement | null;
  }
  get #grantMcpSelectField() {
    return this.querySelector<HTMLElement>("[data-grant-mcp-select-field]");
  }
  get #grantMcpEmptyHint() {
    return this.querySelector<HTMLElement>("[data-grant-mcp-empty-hint]");
  }
  get #grantMcpSubmitBtn() {
    return this.querySelector<HTMLButtonElement>("[data-grant-mcp-submit]");
  }
  get #grantMcpError() {
    return this.querySelector<HTMLElement>("[data-grant-mcp-error]");
  }
  get #addMemberTrigger() {
    return this.querySelector<HTMLButtonElement>("[data-add-member-trigger]");
  }
  get #addMemberDialog() {
    return this.querySelector<HTMLDialogElement>("[data-add-member-dialog]");
  }
  get #addMemberForm() {
    return this.querySelector<HTMLFormElement>("[data-add-member-form]");
  }
  get #addMemberError() {
    return this.querySelector<HTMLElement>("[data-add-member-error]");
  }
  get #membersStatus() {
    return this.querySelector<HTMLElement>("[data-members-status]");
  }
  get #memberList() {
    return this.querySelector<HTMLUListElement>("[data-member-list]");
  }
  get #memberTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-member-template]");
  }
  get #deleteDialog() {
    return this.querySelector<HTMLDialogElement>("[data-delete-project-dialog]");
  }
  get #deleteCopy() {
    return this.querySelector<HTMLElement>("[data-delete-project-copy]");
  }
  get #envDefaultRow() {
    return this.querySelector<HTMLElement>("[data-env-default-row]");
  }
  get #defaultEnvSelect() {
    return this.querySelector("[data-default-env-select]") as HTMLSelectElement | null;
  }
  get #defaultEnvStatus() {
    return this.querySelector<HTMLElement>("[data-default-env-status]");
  }
  get #envGrantsStatus() {
    return this.querySelector<HTMLElement>("[data-env-grants-status]");
  }
  get #envGrantsList() {
    return this.querySelector<HTMLUListElement>("[data-env-grants]");
  }
  get #envGrantTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-env-grant-template]");
  }
  get #grantEnvDialog() {
    return this.querySelector<HTMLDialogElement>("[data-grant-env-dialog]");
  }
  get #grantEnvForm() {
    return this.querySelector<HTMLFormElement>("[data-grant-env-form]");
  }
  get #grantEnvSelectField() {
    return this.querySelector<HTMLElement>("[data-grant-env-select-field]");
  }
  get #grantEnvHostSelect() {
    return this.querySelector("#grant-env-host-select") as HTMLSelectElement | null;
  }
  get #grantEnvAliasField() {
    return this.querySelector<HTMLElement>("[data-grant-env-alias-field]");
  }
  get #grantEnvAliasInput() {
    return this.querySelector<HTMLInputElement>("#grant-env-alias-input");
  }
  get #grantEnvCwdField() {
    return this.querySelector<HTMLElement>("[data-grant-env-cwd-field]");
  }
  get #grantEnvWarning() {
    return this.querySelector<HTMLElement>("[data-grant-env-warning]");
  }
  get #grantEnvEmptyHint() {
    return this.querySelector<HTMLElement>("[data-grant-env-empty-hint]");
  }
  get #grantEnvError() {
    return this.querySelector<HTMLElement>("[data-grant-env-error]");
  }
  get #grantEnvSubmitBtn() {
    return this.querySelector<HTMLButtonElement>("[data-grant-env-submit]");
  }
  get #editEnvGrantDialog() {
    return this.querySelector<HTMLDialogElement>("[data-edit-env-grant-dialog]");
  }
  get #editEnvGrantForm() {
    return this.querySelector<HTMLFormElement>("[data-edit-env-grant-form]");
  }
  get #editEnvGrantError() {
    return this.querySelector<HTMLElement>("[data-edit-env-grant-error]");
  }
  get #envGrantMenu() {
    return this.querySelector<HTMLElement>("[data-env-grant-menu]");
  }

  connectedCallback() {
    this.#controller?.abort();
    this.#controller = new AbortController();
    const { signal } = this.#controller;

    const params = new URLSearchParams(location.search);
    const projectId = params.get("id")?.trim() ?? "";
    if (!projectId) {
      this.#setGlobalStatus("缺少项目 ID，请从工作台选择项目进入。");
      return;
    }
    this.#projectId = projectId;
    if (this.#backChatLink) {
      const conversationId = parseConversationIdParam(params.get("conversation"));
      this.#backChatLink.href = buildProjectUrl(projectId, conversationId);
    }

    this.#renameForm?.addEventListener("submit", (event) => void this.#onRename(event), {
      signal,
    });
    this.#agentForm?.addEventListener("submit", (event) => void this.#onSaveAgent(event), {
      signal,
    });
    this.#bindCredForm?.addEventListener("submit", (event) => void this.#onBindCredential(event), {
      signal,
    });
    this.#addMemberForm?.addEventListener("submit", (event) => void this.#onAddMember(event), {
      signal,
    });
    this.#grantMcpForm?.addEventListener("submit", (event) => void this.#onGrantMcp(event), {
      signal,
    });
    this.#grantEnvForm?.addEventListener("submit", (event) => void this.#onGrantEnv(event), {
      signal,
    });
    this.#editEnvGrantForm?.addEventListener(
      "submit",
      (event) => void this.#onSaveEditEnvGrant(event),
      { signal },
    );
    this.#defaultThinkingForm?.addEventListener(
      "submit",
      (event) => void this.#onSaveDefaultThinking(event),
      { signal },
    );
    this.#defaultThinkingSlider?.addEventListener("input", () => this.#onDefaultThinkingInput(), {
      signal,
    });
    this.#defaultThinkingSlider?.addEventListener("change", () => this.#onDefaultThinkingInput(), {
      signal,
    });
    this.#defaultEnvSelect?.addEventListener("change", () => void this.#onChangeDefaultEnv(), {
      signal,
    });
    this.#grantEnvHostSelect?.addEventListener(
      "change",
      () => {
        const aliasInput = this.#grantEnvAliasInput;
        if (!aliasInput || aliasInput.value.trim().length > 0) return;
        const selected = this.#userEnvHosts.find((h) => h.id === this.#grantEnvHostSelect?.value);
        if (selected) aliasInput.value = selected.name;
      },
      { signal },
    );
    this.#grantEnvDialog?.addEventListener(
      "toggle",
      (event) => {
        if (this.#grantEnvError) {
          this.#grantEnvError.hidden = true;
          this.#grantEnvError.textContent = "";
        }
        if ((event as ToggleEvent).newState === "open") {
          this.#grantEnvForm?.reset();
          this.#renderGrantEnvOptions();
          this.#grantEnvHostSelect?.focus();
        }
      },
      { signal },
    );
    this.#editEnvGrantDialog?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed") {
          this.#editingEnvGrantId = null;
        }
      },
      { signal },
    );
    this.#grantMcpDialog?.addEventListener(
      "toggle",
      (event) => {
        if (this.#grantMcpError) {
          this.#grantMcpError.hidden = true;
          this.#grantMcpError.textContent = "";
        }
        if ((event as ToggleEvent).newState === "open") {
          this.#renderGrantMcpOptions();
          this.#grantMcpSelect?.focus();
        }
      },
      { signal },
    );
    this.#bindCredDialog?.addEventListener(
      "toggle",
      (event) => {
        if (this.#bindCredError) {
          this.#bindCredError.hidden = true;
          this.#bindCredError.textContent = "";
        }
        if ((event as ToggleEvent).newState === "open") {
          this.#renderBindCredentialOptions();
          this.#bindCredSelect?.focus();
        }
      },
      { signal },
    );
    this.#addMemberForm?.querySelector<HTMLInputElement>("#member-email")?.addEventListener(
      "input",
      (event) => {
        (event.currentTarget as HTMLInputElement).removeAttribute("aria-invalid");
        if (this.#addMemberError) {
          this.#addMemberError.hidden = true;
          this.#addMemberError.textContent = "";
        }
      },
      { signal },
    );
    this.#addMemberDialog?.addEventListener(
      "toggle",
      (event) => {
        const emailInput = this.#addMemberForm?.querySelector<HTMLInputElement>("#member-email");
        emailInput?.removeAttribute("aria-invalid");
        if (this.#addMemberError) {
          this.#addMemberError.hidden = true;
          this.#addMemberError.textContent = "";
        }
        if ((event as ToggleEvent).newState === "open") {
          emailInput?.focus();
        }
      },
      { signal },
    );
    this.#modelsSearchInput?.addEventListener(
      "input",
      (event) => {
        this.#modelsSearchQuery = (event.currentTarget as HTMLInputElement).value.trim();
        this.#renderModelsList();
      },
      { signal },
    );
    this.#modelsList?.addEventListener("change", (event) => this.#onModelsListChange(event), {
      signal,
    });
    this.#builtinToolsList?.addEventListener(
      "change",
      (event) => this.#onBuiltinToolsListChange(event),
      { signal },
    );
    this.#builtinToolsForm?.addEventListener(
      "submit",
      (event) => void this.#onSaveBuiltinTools(event),
      { signal },
    );
    this.#setupEnvGrantMenu(signal);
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

  #setupEnvGrantMenu(signal: AbortSignal) {
    const menu = this.#envGrantMenu;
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
        const trigger = this.#envGrantMenuTrigger;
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
        this.#envGrantMenuTrigger = null;
        this.#menuEnvGrantId = null;
      },
      { signal },
    );
  }

  #positionActionMenuFallback(menu: HTMLElement, trigger: HTMLElement) {
    const rect = trigger.getBoundingClientRect();
    const gap = 4;
    const pad = 8;
    const menuWidth = menu.offsetWidth || 140;
    const menuHeight = menu.offsetHeight || 100;
    const left = Math.max(
      pad,
      Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - pad),
    );
    const fitsBelow = rect.bottom + gap + menuHeight <= window.innerHeight - pad;
    const top = fitsBelow ? rect.bottom + gap : Math.max(pad, rect.top - gap - menuHeight);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  #openEnvGrantMenu(trigger: HTMLButtonElement, enterMenu: boolean) {
    const menu = this.#envGrantMenu;
    const grantId = trigger.dataset.grantId;
    if (!menu || !grantId) return;

    if (menu.matches(":popover-open") && this.#envGrantMenuTrigger === trigger) {
      if (enterMenu) {
        const group = menu.querySelector<HTMLElement>('[focusgroup~="menu"]');
        if (group) this.#menuVisibleItems(group)[0]?.focus({ preventScroll: true });
        return;
      }
      menu.hidePopover();
      return;
    }

    if (menu.matches(":popover-open")) {
      this.#envGrantMenuTrigger?.setAttribute("aria-expanded", "false");
      this.#envGrantMenuTrigger?.style.removeProperty("anchor-name");
      menu.hidePopover();
    }

    this.#envGrantMenuTrigger = trigger;
    this.#menuEnvGrantId = grantId;

    if (enterMenu) {
      this.#enterMenuOnOpen.add(menu);
    } else {
      this.#enterMenuOnOpen.delete(menu);
    }

    if (CSS.supports("position-area", "block-end") && !("source" in ToggleEvent.prototype)) {
      trigger.style.setProperty("anchor-name", "--env-grant-menu-anchor");
      menu.style.setProperty("position-anchor", "--env-grant-menu-anchor");
    }

    (menu.showPopover as (options?: { source?: HTMLElement }) => void)({ source: trigger });
  }

  #onPointerDown(event: PointerEvent) {
    if (!(event.target instanceof Element)) return;
    const trigger = event.target.closest<HTMLButtonElement>(
      'button[data-action="open-env-grant-menu"]',
    );
    this.#pointerMenuTrigger = trigger;
  }

  #onKeyDown(event: KeyboardEvent) {
    if (event.key !== "ArrowDown" || !(event.target instanceof Element)) return;
    const trigger = event.target.closest<HTMLButtonElement>(
      'button[data-action="open-env-grant-menu"]',
    );
    if (!trigger) return;
    event.preventDefault();
    this.#openEnvGrantMenu(trigger, true);
  }

  #onDocumentFocusIn(event: FocusEvent) {
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (
      this.#envGrantMenu?.matches(":popover-open") &&
      !this.#envGrantMenu.contains(target) &&
      target !== this.#envGrantMenuTrigger
    ) {
      this.#envGrantMenu.hidePopover();
    }
  }

  disconnectedCallback() {
    this.#controller?.abort();
  }

  #setGlobalStatus(message: string) {
    const el = this.#globalStatus;
    if (!el) return;
    el.textContent = message;
    el.hidden = message.length === 0;
  }

  async #load(signal: AbortSignal) {
    try {
      const [me, detail, providersRes, credsRes, mcpRes, envHostsRes] = await Promise.all([
        apiClient.getMe(signal),
        apiClient.getProject(this.#projectId, signal),
        apiClient.listProviders(signal),
        apiClient.listCredentials(signal),
        apiClient.listMcpServers(signal),
        apiClient.listEnvHosts(signal),
      ]);
      if (signal.aborted) return;

      this.#me = me;
      this.#detail = detail;
      this.#providers = providersRes.providers;
      this.#userCredentials = credsRes.credentials;
      this.#userMcpServers = mcpRes.servers;
      this.#userEnvHosts = envHostsRes.hosts;
      this.#resetModelsDraftFromDetail();
      this.#resetDefaultThinkingFromDetail();
      this.#resetBuiltinToolsDraftFromDetail();

      this.#renderAll(signal);
      this.#setGlobalStatus("");
      this.hidden = false;
    } catch (error) {
      if (signal.aborted || error instanceof UnauthorizedError) return;
      this.#setGlobalStatus(
        error instanceof ApiError ? error.message : "加载项目设置失败，请刷新重试。",
      );
    }
  }

  #renderAll(signal: AbortSignal) {
    const detail = this.#detail;
    if (!detail) return;

    document.title = `设置 · ${detail.project.name} · Zhexin Cloud`;
    if (this.#pageTitle) this.#pageTitle.textContent = `${detail.project.name} · 设置`;
    if (this.#ownerNote) this.#ownerNote.hidden = this.#isOwner;

    const nameInput = this.querySelector<HTMLInputElement>("#project-name-input");
    if (nameInput) {
      nameInput.value = detail.project.name;
      nameInput.disabled = !this.#isOwner;
    }

    if (this.#systemPromptInput) {
      this.#systemPromptInput.value = detail.settings.systemPrompt ?? "";
      this.#systemPromptInput.disabled = !this.#isOwner;
    }

    for (const el of this.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
      "[data-owner-only]",
    )) {
      el.disabled = !this.#isOwner;
    }
    if (this.#bindCredTrigger) {
      this.#bindCredTrigger.hidden = !this.#isOwner;
    }
    if (this.#addMemberTrigger) {
      this.#addMemberTrigger.hidden = !this.#isOwner;
    }

    this.#renderScopedModels();
    this.#renderProviderBindings();
    this.#renderBindCredentialOptions();
    this.#renderBuiltinTools();
    this.#renderMcpGrants();
    this.#renderGrantMcpOptions();
    this.#renderEnvGrants();
    this.#renderGrantEnvOptions();
    this.#renderMembers(signal);
  }

  #resetModelsDraftFromDetail() {
    const saved = this.#detail?.settings.enabledModels;
    if (saved === undefined || saved.length === 0) {
      this.#draftScopeMode = "unrestricted";
      this.#draftEnabledKeys = new Set();
    } else {
      this.#draftScopeMode = "scoped";
      this.#draftEnabledKeys = new Set(
        saved.map((item) => encodeModelKey(item.provider, item.modelId)),
      );
    }
    this.#modelsStatusNotice = "";
  }

  #isDraftModelEnabled(providerId: string, modelId: string): boolean {
    if (this.#draftScopeMode === "unrestricted") return true;
    return this.#draftEnabledKeys.has(encodeModelKey(providerId, modelId));
  }

  #materializeScopedDraft() {
    if (this.#draftScopeMode === "scoped") return;
    const next = new Set<string>();
    for (const provider of getBoundProjectProviders(this.#providers, this.#detail)) {
      for (const model of provider.models) {
        next.add(encodeModelKey(provider.id, model.id));
      }
    }
    this.#draftScopeMode = "scoped";
    this.#draftEnabledKeys = next;
  }

  #isModelsDirty(): boolean {
    const saved = this.#detail?.settings.enabledModels;
    const savedIsUnrestricted = saved === undefined || saved.length === 0;
    if (savedIsUnrestricted) {
      return this.#draftScopeMode === "scoped";
    }
    if (this.#draftScopeMode === "unrestricted") return true;
    if (this.#draftEnabledKeys.size !== saved.length) return true;
    for (const item of saved) {
      if (!this.#draftEnabledKeys.has(encodeModelKey(item.provider, item.modelId))) {
        return true;
      }
    }
    return false;
  }

  #buildEnabledModelsPayload(): ModelRef[] | null {
    if (this.#draftScopeMode === "unrestricted" || this.#draftEnabledKeys.size === 0) {
      return null;
    }
    const ordered: ModelRef[] = [];
    const addedKeys = new Set<string>();
    for (const provider of this.#providers) {
      for (const model of provider.models) {
        const key = encodeModelKey(provider.id, model.id);
        if (this.#draftEnabledKeys.has(key)) {
          ordered.push({
            provider: provider.id as ModelRef["provider"],
            modelId: model.id,
          });
          addedKeys.add(key);
        }
      }
    }
    for (const key of this.#draftEnabledKeys) {
      if (addedKeys.has(key)) continue;
      const parsed = decodeModelKey(key);
      if (parsed) ordered.push(parsed);
    }
    return ordered.length === 0 ? null : ordered;
  }

  #getFilteredModelGroups(): readonly FilteredProviderGroup[] {
    const boundProviders = getBoundProjectProviders(this.#providers, this.#detail);
    const query = this.#modelsSearchQuery.toLowerCase();
    const groups: FilteredProviderGroup[] = [];

    for (const provider of boundProviders) {
      if (this.#modelsProviderFilter !== "all" && provider.id !== this.#modelsProviderFilter) {
        continue;
      }
      const providerMatchesQuery =
        query.length > 0 &&
        (provider.name.toLowerCase().includes(query) || provider.id.toLowerCase().includes(query));

      const matchedModels = provider.models.filter((model) => {
        const enabled = this.#isDraftModelEnabled(provider.id, model.id);
        if (this.#modelsStatusFilter === "enabled" && !enabled) return false;
        if (this.#modelsStatusFilter === "disabled" && enabled) return false;
        if (query.length === 0 || providerMatchesQuery) return true;
        return model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query);
      });

      if (matchedModels.length > 0) {
        groups.push({ provider, models: matchedModels });
      }
    }
    return groups;
  }

  #renderScopedModels() {
    const boundProviders = getBoundProjectProviders(this.#providers, this.#detail);
    const hasBound = boundProviders.length > 0;

    if (
      this.#modelsProviderFilter !== "all" &&
      !boundProviders.some((item) => item.id === this.#modelsProviderFilter)
    ) {
      this.#modelsProviderFilter = "all";
    }

    if (this.#modelsEmptyState) this.#modelsEmptyState.hidden = hasBound;
    if (this.#modelsPanel) this.#modelsPanel.hidden = !hasBound;

    if (!hasBound) {
      if (this.#modelsScopeBadge) {
        this.#modelsScopeBadge.textContent = "未授权凭证";
        this.#modelsScopeBadge.className = "badge neutral scope-badge";
      }
      this.#renderDefaultThinkingLevel();
      return;
    }

    this.#renderModelsProviderTabs(boundProviders);
    this.#renderModelsStatusTabs();
    this.#renderModelsList();
    this.#syncModelsSummaryAndFooter();
    this.#renderDefaultThinkingLevel();
  }

  #renderModelsProviderTabs(boundProviders: readonly ProviderCatalogItem[]) {
    const container = this.#modelsProviderTabs;
    const template = this.#modelFilterChipTemplate;
    if (!container || !template) return;

    if (boundProviders.length < 2) {
      container.hidden = true;
      container.replaceChildren();
      return;
    }

    container.hidden = false;
    const makeChip = (providerId: string, label: string) => {
      const fragment = template.content.cloneNode(true) as DocumentFragment;
      const btn = fragment.querySelector<HTMLButtonElement>("button");
      if (btn) {
        btn.dataset.providerId = providerId;
        btn.textContent = label;
        btn.setAttribute("aria-pressed", String(this.#modelsProviderFilter === providerId));
      }
      return fragment;
    };

    const totalBound = boundProviders.reduce((sum, p) => sum + p.models.length, 0);
    const totalEnabled = boundProviders.reduce(
      (sum, p) => sum + p.models.filter((m) => this.#isDraftModelEnabled(p.id, m.id)).length,
      0,
    );

    const nodes: DocumentFragment[] = [makeChip("all", `全部 (${totalEnabled}/${totalBound})`)];
    for (const provider of boundProviders) {
      const enabledCount = provider.models.filter((m) =>
        this.#isDraftModelEnabled(provider.id, m.id),
      ).length;
      nodes.push(
        makeChip(provider.id, `${provider.name} (${enabledCount}/${provider.models.length})`),
      );
    }
    container.replaceChildren(...nodes);
  }

  #renderModelsStatusTabs() {
    for (const btn of this.querySelectorAll<HTMLButtonElement>(
      'button[data-action="filter-model-status"]',
    )) {
      btn.setAttribute("aria-pressed", String(btn.dataset.status === this.#modelsStatusFilter));
    }
  }

  #syncRowDefaultButton(
    btn: HTMLButtonElement,
    providerId: string,
    modelId: string,
    enabled: boolean,
  ) {
    if (!this.#isOwner) {
      btn.hidden = true;
      return;
    }
    const explicitDefault = this.#detail?.settings.defaultModel;
    const isExplicitDefault =
      explicitDefault !== undefined &&
      explicitDefault.provider === providerId &&
      explicitDefault.modelId === modelId;

    btn.dataset.providerId = providerId;
    btn.dataset.modelId = modelId;
    btn.disabled = this.#savingModels;

    if (isExplicitDefault) {
      btn.dataset.action = "clear-default-model";
      btn.textContent = "取消默认";
      btn.classList.add("is-default");
      btn.hidden = false;
    } else if (enabled) {
      btn.dataset.action = "set-default-model";
      btn.textContent = "设为默认";
      btn.classList.remove("is-default");
      btn.hidden = false;
    } else {
      btn.hidden = true;
    }
  }

  #renderModelsList() {
    const container = this.#modelsList;
    const groupTemplate = this.#modelGroupTemplate;
    const itemTemplate = this.#modelItemTemplate;
    const tagTemplate = this.#modelTagTemplate;
    if (!container || !groupTemplate || !itemTemplate || !tagTemplate) return;

    const groups = this.#getFilteredModelGroups();
    if (groups.length === 0) {
      const empty = document.createElement("p");
      empty.className = "models-no-match";
      empty.textContent = "没有匹配当前筛选条件的模型。";
      container.replaceChildren(empty);
      this.#syncModelsSummaryAndFooter();
      return;
    }

    const resolvedDefault = resolveDefaultProjectModel(this.#providers, this.#detail);
    const defaultKey = resolvedDefault
      ? encodeModelKey(resolvedDefault.model.provider, resolvedDefault.model.modelId)
      : "";
    const isExplicitDefault = resolvedDefault?.isExplicit ?? false;
    const isReadonly = !this.#isOwner;

    const makeTag = (text: string, variant?: "accent") => {
      const frag = tagTemplate.content.cloneNode(true) as DocumentFragment;
      const span = frag.querySelector<HTMLElement>(".model-tag");
      if (span) {
        span.textContent = text;
        if (variant) span.classList.add(variant);
      }
      return frag;
    };

    const groupFragments = groups.map(({ provider, models }) => {
      const groupFrag = groupTemplate.content.cloneNode(true) as DocumentFragment;
      const sectionEl = groupFrag.querySelector<HTMLElement>(".model-provider-group");
      const providerCheckbox = groupFrag.querySelector<HTMLInputElement>("[data-provider-toggle]");
      const providerNameEl = groupFrag.querySelector<HTMLElement>("[data-group-provider-name]");
      const countEl = groupFrag.querySelector<HTMLElement>("[data-group-count]");
      const itemsList = groupFrag.querySelector<HTMLUListElement>("[data-group-items]");

      if (sectionEl) sectionEl.dataset.providerId = provider.id;
      if (providerNameEl) providerNameEl.textContent = provider.name;

      let enabledInGroup = 0;
      const itemFragments = models.map((model) => {
        const enabled = this.#isDraftModelEnabled(provider.id, model.id);
        if (enabled) enabledInGroup++;

        const itemFrag = itemTemplate.content.cloneNode(true) as DocumentFragment;
        const checkbox = itemFrag.querySelector<HTMLInputElement>("[data-model-toggle]");
        const nameEl = itemFrag.querySelector<HTMLElement>("[data-model-name]");
        const tagsEl = itemFrag.querySelector<HTMLElement>("[data-model-tags]");
        const idEl = itemFrag.querySelector<HTMLElement>("[data-model-id]");
        const defaultBtn = itemFrag.querySelector<HTMLButtonElement>("[data-model-default-btn]");

        const key = encodeModelKey(provider.id, model.id);
        if (checkbox) {
          checkbox.dataset.providerId = provider.id;
          checkbox.dataset.modelId = model.id;
          checkbox.dataset.modelKey = key;
          checkbox.checked = enabled;
          checkbox.disabled = isReadonly;
        }
        if (nameEl) nameEl.textContent = model.name;
        if (idEl) idEl.textContent = model.id;
        if (tagsEl) {
          const tags: DocumentFragment[] = [];
          if (key === defaultKey) {
            tags.push(makeTag(isExplicitDefault ? "默认" : "默认（自动）", "accent"));
          }
          if (model.reasoning) tags.push(makeTag("推理"));
          if (model.supportsImages) tags.push(makeTag("图像"));
          if (model.contextWindow > 0) {
            tags.push(makeTag(formatContextWindow(model.contextWindow)));
          }
          tagsEl.replaceChildren(...tags);
        }
        if (defaultBtn) {
          this.#syncRowDefaultButton(defaultBtn, provider.id, model.id, enabled);
        }
        return itemFrag;
      });

      if (providerCheckbox) {
        providerCheckbox.dataset.providerId = provider.id;
        providerCheckbox.checked = enabledInGroup === models.length;
        providerCheckbox.indeterminate = enabledInGroup > 0 && enabledInGroup < models.length;
        providerCheckbox.disabled = isReadonly;
      }
      if (countEl) {
        countEl.textContent = `${enabledInGroup} / ${models.length}`;
      }
      itemsList?.replaceChildren(...itemFragments);
      return groupFrag;
    });

    container.replaceChildren(...groupFragments);
    this.#syncModelsSummaryAndFooter();
  }

  #syncModelsSummaryAndFooter() {
    const boundProviders = getBoundProjectProviders(this.#providers, this.#detail);
    const boundProviderIds = new Set(boundProviders.map((p) => p.id));

    let totalBound = 0;
    let enabledBound = 0;
    for (const provider of boundProviders) {
      totalBound += provider.models.length;
      for (const model of provider.models) {
        if (this.#isDraftModelEnabled(provider.id, model.id)) {
          enabledBound++;
        }
      }
    }

    const emptyMeansAll = this.#draftScopeMode === "scoped" && this.#draftEnabledKeys.size === 0;

    if (this.#modelsScopeBadge) {
      if (this.#draftScopeMode === "unrestricted" || emptyMeansAll) {
        this.#modelsScopeBadge.textContent = `全部启用 · ${totalBound}`;
        this.#modelsScopeBadge.className = "badge neutral scope-badge";
      } else {
        this.#modelsScopeBadge.textContent = `已启用 ${enabledBound} / ${totalBound}`;
        this.#modelsScopeBadge.className = "badge scope-badge";
      }
    }

    // Sync provider tabs counts in place without rebuilding focus.
    if (this.#modelsProviderTabs && !this.#modelsProviderTabs.hidden) {
      for (const btn of this.#modelsProviderTabs.querySelectorAll<HTMLButtonElement>(
        'button[data-action="filter-model-provider"]',
      )) {
        const pid = btn.dataset.providerId;
        if (pid === "all") {
          btn.textContent = `全部 (${enabledBound}/${totalBound})`;
        } else if (pid) {
          const provider = boundProviders.find((p) => p.id === pid);
          if (provider) {
            const count = provider.models.filter((m) =>
              this.#isDraftModelEnabled(provider.id, m.id),
            ).length;
            btn.textContent = `${provider.name} (${count}/${provider.models.length})`;
          }
        }
      }
    }

    // Sync visible filter summary.
    if (this.#modelsFilterSummary && this.#modelsList) {
      const visibleBoxes = this.#modelsList.querySelectorAll<HTMLInputElement>(
        "input[data-model-toggle]",
      );
      let visibleEnabled = 0;
      for (const box of visibleBoxes) {
        if (box.checked) visibleEnabled++;
      }
      const hasFilter =
        this.#modelsSearchQuery.length > 0 ||
        this.#modelsProviderFilter !== "all" ||
        this.#modelsStatusFilter !== "all";
      this.#modelsFilterSummary.textContent = hasFilter
        ? `当前筛选 ${visibleBoxes.length} / ${totalBound} 个模型（已启用 ${visibleEnabled} 个）`
        : `共 ${totalBound} 个模型，已启用 ${enabledBound} 个`;
    }

    // Note any preserved entries for unbound providers.
    if (this.#modelsPreservedNote) {
      let preservedCount = 0;
      if (this.#draftScopeMode === "scoped") {
        for (const key of this.#draftEnabledKeys) {
          const parsed = decodeModelKey(key);
          if (parsed && !boundProviderIds.has(parsed.provider)) {
            preservedCount++;
          }
        }
      }
      if (preservedCount > 0) {
        this.#modelsPreservedNote.textContent = `另保留 ${preservedCount} 个当前未授权提供商的模型配置。`;
        this.#modelsPreservedNote.hidden = false;
      } else {
        this.#modelsPreservedNote.hidden = true;
        this.#modelsPreservedNote.textContent = "";
      }
    }

    const dirty = this.#isModelsDirty();
    const defaultModel = this.#detail?.settings.defaultModel;
    const defaultWillBeCleared =
      dirty &&
      !emptyMeansAll &&
      defaultModel !== undefined &&
      !this.#isDraftModelEnabled(defaultModel.provider, defaultModel.modelId);

    if (this.#modelsSaveBtn) {
      this.#modelsSaveBtn.disabled = !this.#isOwner || this.#savingModels || !dirty;
    }
    if (this.#modelsDiscardBtn) {
      this.#modelsDiscardBtn.hidden = !this.#isOwner || !dirty;
      this.#modelsDiscardBtn.disabled = this.#savingModels;
    }
    if (this.#modelsList) {
      for (const btn of this.#modelsList.querySelectorAll<HTMLButtonElement>(
        "[data-model-default-btn]",
      )) {
        btn.disabled = this.#savingModels;
      }
    }
    if (this.#modelsStatus) {
      if (this.#modelsStatusNotice) {
        this.#modelsStatus.textContent = this.#modelsStatusNotice;
      } else if (emptyMeansAll) {
        this.#modelsStatus.textContent = "未勾选任何模型，保存后将默认启用全部模型。";
      } else if (defaultWillBeCleared) {
        this.#modelsStatus.textContent = "有未保存的更改（保存后将清除已禁用的默认模型）。";
      } else if (dirty) {
        this.#modelsStatus.textContent = "有未保存的更改。";
      } else {
        this.#modelsStatus.textContent = "";
      }
    }
  }

  #syncProviderGroupHeader(groupEl: Element) {
    const boxes = groupEl.querySelectorAll<HTMLInputElement>("input[data-model-toggle]");
    let enabledCount = 0;
    for (const box of boxes) {
      if (box.checked) enabledCount++;
    }
    const toggle = groupEl.querySelector<HTMLInputElement>("input[data-provider-toggle]");
    if (toggle) {
      toggle.checked = boxes.length > 0 && enabledCount === boxes.length;
      toggle.indeterminate = enabledCount > 0 && enabledCount < boxes.length;
    }
    const countEl = groupEl.querySelector<HTMLElement>("[data-group-count]");
    if (countEl) {
      countEl.textContent = `${enabledCount} / ${boxes.length}`;
    }
  }

  #onModelsListChange(event: Event) {
    if (!this.#isOwner) return;
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.type !== "checkbox") return;

    this.#modelsStatusNotice = "";
    const groupEl = target.closest(".model-provider-group");

    if (target.hasAttribute("data-model-toggle")) {
      const key = target.dataset.modelKey;
      const providerId = target.dataset.providerId;
      const modelId = target.dataset.modelId;
      if (!key || !providerId || !modelId) return;
      this.#materializeScopedDraft();
      if (target.checked) {
        this.#draftEnabledKeys.add(key);
      } else {
        this.#draftEnabledKeys.delete(key);
      }
      const rowBtn = target
        .closest(".model-row")
        ?.querySelector<HTMLButtonElement>("[data-model-default-btn]");
      if (rowBtn) {
        this.#syncRowDefaultButton(rowBtn, providerId, modelId, target.checked);
      }
      if (groupEl) this.#syncProviderGroupHeader(groupEl);
      this.#syncModelsSummaryAndFooter();
      return;
    }

    if (target.hasAttribute("data-provider-toggle") && groupEl) {
      const nextChecked = target.checked;
      this.#materializeScopedDraft();
      const boxes = groupEl.querySelectorAll<HTMLInputElement>("input[data-model-toggle]");
      for (const box of boxes) {
        const key = box.dataset.modelKey;
        const providerId = box.dataset.providerId;
        const modelId = box.dataset.modelId;
        if (!key || !providerId || !modelId) continue;
        box.checked = nextChecked;
        if (nextChecked) {
          this.#draftEnabledKeys.add(key);
        } else {
          this.#draftEnabledKeys.delete(key);
        }
        const rowBtn = box
          .closest(".model-row")
          ?.querySelector<HTMLButtonElement>("[data-model-default-btn]");
        if (rowBtn) {
          this.#syncRowDefaultButton(rowBtn, providerId, modelId, nextChecked);
        }
      }
      this.#syncProviderGroupHeader(groupEl);
      this.#syncModelsSummaryAndFooter();
    }
  }

  async #onSaveModels() {
    if (!this.#isOwner || this.#savingModels || !this.#isModelsDirty()) return;

    this.#savingModels = true;
    this.#modelsStatusNotice = "";
    this.#syncModelsSummaryAndFooter();

    try {
      const enabledModelsPayload = this.#buildEnabledModelsPayload();
      const { settings } = await apiClient.updateProjectSettings(this.#projectId, {
        enabledModels: enabledModelsPayload,
      });
      if (this.#detail) {
        this.#detail = { ...this.#detail, settings };
      }
      this.#resetModelsDraftFromDetail();
      this.#modelsStatusNotice = "可用模型配置已保存。";
      this.#renderScopedModels();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      this.#modelsStatusNotice =
        error instanceof ApiError ? error.message : "保存可用模型失败，请重试。";
      this.#syncModelsSummaryAndFooter();
    } finally {
      this.#savingModels = false;
      this.#syncModelsSummaryAndFooter();
    }
  }

  async #onSetDefaultModel(providerId: string, modelId: string) {
    if (!this.#isOwner || this.#savingModels || !this.#detail) return;
    if (!this.#isDraftModelEnabled(providerId, modelId)) return;

    this.#savingModels = true;
    this.#modelsStatusNotice = "";
    this.#syncModelsSummaryAndFooter();

    try {
      const serverEnabledSet = buildEnabledModelSet(this.#detail.settings.enabledModels);
      const needsScopeSave =
        this.#isModelsDirty() && !isModelEnabledInSet(serverEnabledSet, providerId, modelId);

      const defaultModel: ModelRef = {
        provider: providerId as ModelRef["provider"],
        modelId,
      };
      const { settings } = await apiClient.updateProjectSettings(this.#projectId, {
        defaultModel,
        ...(needsScopeSave ? { enabledModels: this.#buildEnabledModelsPayload() } : {}),
      });
      this.#detail = { ...this.#detail, settings };
      if (needsScopeSave) {
        this.#resetModelsDraftFromDetail();
      }
      const catalogEntry = findCatalogModel(this.#providers, providerId, modelId);
      const modelLabel = catalogEntry?.model.name ?? modelId;
      this.#modelsStatusNotice = `已将「${modelLabel}」设为默认模型。`;
      this.#renderModelsList();
      this.#renderDefaultThinkingLevel();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      this.#modelsStatusNotice =
        error instanceof ApiError ? error.message : "设置默认模型失败，请重试。";
      this.#syncModelsSummaryAndFooter();
    } finally {
      this.#savingModels = false;
      this.#syncModelsSummaryAndFooter();
    }
  }

  async #onClearDefaultModel() {
    if (!this.#isOwner || this.#savingModels || !this.#detail) return;

    this.#savingModels = true;
    this.#modelsStatusNotice = "";
    this.#syncModelsSummaryAndFooter();

    try {
      const { settings } = await apiClient.updateProjectSettings(this.#projectId, {
        defaultModel: null,
      });
      this.#detail = { ...this.#detail, settings };
      this.#modelsStatusNotice = "已取消默认模型，将自动使用字母序首个可用模型。";
      this.#renderModelsList();
      this.#renderDefaultThinkingLevel();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      this.#modelsStatusNotice =
        error instanceof ApiError ? error.message : "取消默认模型失败，请重试。";
      this.#syncModelsSummaryAndFooter();
    } finally {
      this.#savingModels = false;
      this.#syncModelsSummaryAndFooter();
    }
  }

  #resetDefaultThinkingFromDetail() {
    this.#draftDefaultThinkingLevel = this.#detail?.settings.defaultThinkingLevel ?? "off";
    this.#defaultThinkingStatusNotice = "";
  }

  #isDefaultThinkingDirty(): boolean {
    const saved = this.#detail?.settings.defaultThinkingLevel ?? "off";
    return this.#draftDefaultThinkingLevel !== saved;
  }

  #renderDefaultThinkingLevel() {
    const control = this.#defaultThinkingControl;
    const slider = this.#defaultThinkingSlider;
    const output = this.#defaultThinkingValue;
    const ticks = this.#defaultThinkingTicks;
    const saveBtn = this.#defaultThinkingSaveBtn;
    const status = this.#defaultThinkingStatus;
    const hint = this.#defaultThinkingHint;
    if (!slider) return;

    const maxIndex = THINKING_LEVELS.length - 1;
    const activeIndex = Math.max(0, THINKING_LEVELS.indexOf(this.#draftDefaultThinkingLevel));
    const level = THINKING_LEVELS[activeIndex] ?? "off";

    slider.min = "0";
    slider.max = String(maxIndex);
    slider.step = "1";
    slider.value = String(activeIndex);
    slider.disabled = !this.#isOwner || this.#savingDefaultThinking;
    slider.style.setProperty("--attr-min", "0");
    slider.style.setProperty("--attr-max", String(maxIndex));
    slider.style.setProperty("--control-value", String(activeIndex));
    slider.setAttribute("aria-valuetext", `默认思考等级：${level}`);

    if (output && output.textContent !== level) {
      output.textContent = level;
    }
    if (control) {
      control.dataset.thinkingLevel = level;
      control.dataset.thinkingActive = level === "off" ? "false" : "true";
    }
    if (ticks) {
      const children = ticks.children;
      for (let i = 0; i < children.length; i += 1) {
        const dot = children[i];
        if (!(dot instanceof HTMLElement)) continue;
        dot.classList.toggle("is-filled", level !== "off" && i <= activeIndex);
        dot.classList.toggle("is-current", i === activeIndex);
      }
    }

    const dirty = this.#isDefaultThinkingDirty();
    if (saveBtn) {
      saveBtn.disabled = !this.#isOwner || this.#savingDefaultThinking || !dirty;
    }

    if (status) {
      if (this.#savingDefaultThinking) {
        status.textContent = "保存中…";
      } else if (this.#defaultThinkingStatusNotice) {
        status.textContent = this.#defaultThinkingStatusNotice;
      } else if (dirty) {
        status.textContent = "有未保存的更改。";
      } else {
        status.textContent = "";
      }
    }

    if (hint) {
      const resolvedDefault = resolveDefaultProjectModel(this.#providers, this.#detail);
      if (resolvedDefault) {
        const supported = getModelThinkingLevels(this.#providers, resolvedDefault.model);
        const effective = clampThinkingLevelForLevels(supported, this.#draftDefaultThinkingLevel);
        if (effective !== this.#draftDefaultThinkingLevel) {
          const catalogEntry = findCatalogModel(
            this.#providers,
            resolvedDefault.model.provider,
            resolvedDefault.model.modelId,
          );
          const modelName = catalogEntry?.model.name ?? resolvedDefault.model.modelId;
          const onlyOff = supported.length === 1 && supported[0] === "off";
          hint.textContent = onlyOff
            ? `当前模型（${modelName}）不支持思考模式，新对话将自动使用 off；切换至推理模型时仍会应用 ${this.#draftDefaultThinkingLevel}。`
            : `当前模型（${modelName}）不支持 ${this.#draftDefaultThinkingLevel}，新对话将自动调整为 ${effective}。`;
        } else {
          hint.textContent = "默认思考等级。";
        }
      } else {
        hint.textContent = "默认思考等级。";
      }
    }
  }

  #onDefaultThinkingInput() {
    if (!this.#isOwner || !this.#defaultThinkingSlider) return;
    const index = Math.min(
      THINKING_LEVELS.length - 1,
      Math.max(0, Number(this.#defaultThinkingSlider.value) || 0),
    );
    const level = THINKING_LEVELS[index] ?? "off";
    this.#draftDefaultThinkingLevel = level;
    this.#defaultThinkingStatusNotice = "";
    this.#renderDefaultThinkingLevel();
  }

  async #onSaveDefaultThinking(event: SubmitEvent) {
    event.preventDefault();
    if (!this.#isOwner || this.#savingDefaultThinking || !this.#isDefaultThinkingDirty()) return;

    this.#savingDefaultThinking = true;
    this.#defaultThinkingStatusNotice = "";
    this.#renderDefaultThinkingLevel();

    try {
      const { settings } = await apiClient.updateProjectSettings(this.#projectId, {
        defaultThinkingLevel:
          this.#draftDefaultThinkingLevel === "off" ? null : this.#draftDefaultThinkingLevel,
      });
      if (this.#detail) {
        this.#detail = { ...this.#detail, settings };
      }
      this.#resetDefaultThinkingFromDetail();
      this.#defaultThinkingStatusNotice = "已保存。";
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      this.#defaultThinkingStatusNotice =
        error instanceof ApiError ? error.message : "保存默认思考等级失败，请重试。";
    } finally {
      this.#savingDefaultThinking = false;
      this.#renderDefaultThinkingLevel();
    }
  }

  #providerName(providerId: string): string {
    return this.#providers.find((p) => p.id === providerId)?.name ?? providerId;
  }

  #renderBindCredentialOptions() {
    const select = this.#bindCredSelect;
    const selectField = this.#bindSelectField;
    const emptyHint = this.#bindEmptyHint;
    const submitBtn = this.#bindSubmitBtn;
    if (!select) return;

    const hasCreds = this.#userCredentials.length > 0;
    if (selectField) selectField.hidden = !hasCreds;
    if (emptyHint) emptyHint.hidden = hasCreds;
    if (submitBtn) submitBtn.hidden = !hasCreds;
    if (!hasCreds) {
      select.replaceChildren();
      return;
    }

    const boundIds = new Set((this.#detail?.credentials ?? []).map((item) => item.credentialId));
    const groups: HTMLOptGroupElement[] = [];
    for (const provider of this.#providers) {
      const creds = this.#userCredentials.filter((cred) => cred.provider === provider.id);
      if (creds.length === 0) continue;
      const group = document.createElement("optgroup");
      group.label = provider.name;
      for (const cred of creds) {
        const opt = document.createElement("option");
        opt.value = cred.id;
        opt.textContent = boundIds.has(cred.id)
          ? `${cred.name} (${cred.hint}) · 已授权`
          : `${cred.name} (${cred.hint})`;
        group.appendChild(opt);
      }
      groups.push(group);
    }
    select.replaceChildren(...groups);
  }

  #renderProviderBindings() {
    const list = this.#providerBindingsList;
    const template = this.#providerBindingTemplate;
    const detail = this.#detail;
    if (!list || !template || !detail) return;

    const nodes = detail.credentials.map((bound) => {
      const fragment = template.content.cloneNode(true) as DocumentFragment;
      const nameEl = fragment.querySelector<HTMLElement>("[data-binding-name]");
      const labelEl = fragment.querySelector<HTMLElement>("[data-provider-label]");
      const detailEl = fragment.querySelector<HTMLElement>("[data-binding-detail]");
      const unbindBtn = fragment.querySelector<HTMLButtonElement>(
        'button[data-action="unbind-credential"]',
      );

      if (nameEl) nameEl.textContent = bound.name;
      if (labelEl) labelEl.textContent = this.#providerName(bound.provider);
      if (detailEl) {
        detailEl.textContent = `${bound.hint} · 授权于 ${formatDateTime(bound.createdAt)}`;
      }
      if (unbindBtn) {
        unbindBtn.dataset.providerId = bound.provider;
        unbindBtn.hidden = !this.#isOwner;
      }
      return fragment;
    });

    list.replaceChildren(...nodes);
    if (this.#credsStatus) {
      this.#credsStatus.textContent =
        detail.credentials.length === 0
          ? this.#isOwner
            ? "暂未授权任何模型凭证，点击右上角 + 添加授权。"
            : "该项目暂未授权任何模型凭证。"
          : "";
    }
  }

  #resetBuiltinToolsDraftFromDetail() {
    this.#draftBuiltinTools = new Map();
    const detail = this.#detail;
    if (!detail) return;
    for (const tool of detail.builtinTools) {
      const saved = detail.settings.builtinTools[tool.id];
      this.#draftBuiltinTools.set(tool.id, {
        enabled: saved?.enabled ?? tool.defaultEnabled,
        exposure: saved?.exposure ?? tool.defaultExposure,
      });
    }
    this.#builtinToolsStatusNotice = "";
  }

  #hasBuiltinToolsDraftChanges(): boolean {
    const detail = this.#detail;
    if (!detail) return false;
    for (const tool of detail.builtinTools) {
      const saved = detail.settings.builtinTools[tool.id];
      const savedEnabled = saved?.enabled ?? tool.defaultEnabled;
      const savedExposure = saved?.exposure ?? tool.defaultExposure;
      const draft = this.#draftBuiltinTools.get(tool.id);
      if (!draft) continue;
      if (draft.enabled !== savedEnabled || draft.exposure !== savedExposure) {
        return true;
      }
    }
    return false;
  }

  #renderBuiltinTools() {
    const list = this.#builtinToolsList;
    const template = this.#builtinToolTemplate;
    const detail = this.#detail;
    if (!list || !template || !detail) return;

    const existingById = new Map<string, HTMLLIElement>();
    for (const child of list.children) {
      if (child instanceof HTMLLIElement && child.dataset.toolId) {
        existingById.set(child.dataset.toolId, child);
      }
    }

    const activeIds = new Set<string>();
    for (const tool of detail.builtinTools) {
      activeIds.add(tool.id);
      let row = existingById.get(tool.id);
      if (!row) {
        const fragment = template.content.cloneNode(true) as DocumentFragment;
        const created = fragment.firstElementChild;
        if (!(created instanceof HTMLLIElement)) continue;
        created.dataset.toolId = tool.id;
        list.appendChild(created);
        row = created;
      }

      const draft = this.#draftBuiltinTools.get(tool.id) ?? {
        enabled: tool.defaultEnabled,
        exposure: tool.defaultExposure,
      };

      const enabledInput = row.querySelector<HTMLInputElement>("[data-builtin-tool-enabled]");
      const labelEl = row.querySelector<HTMLLabelElement>("[data-builtin-tool-label]");
      const nameEl = row.querySelector<HTMLElement>("[data-builtin-tool-name]");
      const stateEl = row.querySelector<HTMLElement>("[data-builtin-tool-state]");
      const descEl = row.querySelector<HTMLElement>("[data-builtin-tool-desc]");
      const exposureGroup = row.querySelector<HTMLFieldSetElement>(
        "[data-builtin-tool-exposure-group]",
      );
      const exposureLegend = row.querySelector<HTMLLegendElement>(
        "[data-builtin-tool-exposure-legend]",
      );
      const directInput = row.querySelector<HTMLInputElement>(
        "[data-builtin-tool-exposure-direct]",
      );
      const directLabel = row.querySelector<HTMLLabelElement>(
        "[data-builtin-tool-exposure-direct-label]",
      );
      const codemodeInput = row.querySelector<HTMLInputElement>(
        "[data-builtin-tool-exposure-codemode]",
      );
      const codemodeLabel = row.querySelector<HTMLLabelElement>(
        "[data-builtin-tool-exposure-codemode-label]",
      );

      const enabledId = `builtin-tool-enabled-${tool.id}`;
      const exposureName = `builtin-tool-exposure-${tool.id}`;
      const directId = `builtin-tool-exposure-${tool.id}-direct`;
      const codemodeId = `builtin-tool-exposure-${tool.id}-codemode`;

      if (enabledInput) {
        enabledInput.id = enabledId;
        enabledInput.name = enabledId;
        enabledInput.checked = draft.enabled;
        enabledInput.disabled = !this.#isOwner || this.#savingBuiltinTools;
        enabledInput.dataset.toolId = tool.id;
      }
      if (labelEl) {
        labelEl.htmlFor = enabledId;
      }
      if (nameEl) {
        nameEl.textContent = tool.name;
      }
      if (stateEl) {
        stateEl.textContent = draft.enabled
          ? draft.exposure === "direct"
            ? "Direct"
            : "仅 Codemode"
          : "已禁用";
        stateEl.classList.toggle("neutral", !draft.enabled);
      }
      if (descEl) {
        descEl.textContent = tool.description;
      }
      if (exposureLegend) {
        exposureLegend.textContent = `${tool.name} 的可见形式`;
      }
      if (exposureGroup) {
        exposureGroup.disabled = !this.#isOwner || !draft.enabled || this.#savingBuiltinTools;
      }
      if (directInput) {
        directInput.id = directId;
        directInput.name = exposureName;
        directInput.checked = draft.exposure === "direct";
        directInput.dataset.toolId = tool.id;
      }
      if (directLabel) {
        directLabel.htmlFor = directId;
      }
      if (codemodeInput) {
        codemodeInput.id = codemodeId;
        codemodeInput.name = exposureName;
        codemodeInput.checked = draft.exposure === "codemode";
        codemodeInput.dataset.toolId = tool.id;
      }
      if (codemodeLabel) {
        codemodeLabel.htmlFor = codemodeId;
      }
    }

    for (const [id, row] of existingById) {
      if (!activeIds.has(id)) {
        row.remove();
      }
    }

    this.#renderBuiltinToolsFooter();
  }

  #renderBuiltinToolsFooter() {
    const dirty = this.#hasBuiltinToolsDraftChanges();
    if (this.#builtinToolsSaveBtn) {
      this.#builtinToolsSaveBtn.hidden = !this.#isOwner;
      this.#builtinToolsSaveBtn.disabled = !this.#isOwner || this.#savingBuiltinTools || !dirty;
    }
    if (this.#builtinToolsDiscardBtn) {
      this.#builtinToolsDiscardBtn.hidden = !this.#isOwner || !dirty;
      this.#builtinToolsDiscardBtn.disabled = this.#savingBuiltinTools;
    }
    if (this.#builtinToolsStatus) {
      if (this.#builtinToolsStatusNotice) {
        this.#builtinToolsStatus.textContent = this.#builtinToolsStatusNotice;
      } else if (dirty) {
        this.#builtinToolsStatus.textContent = "有未保存的更改。";
      } else {
        this.#builtinToolsStatus.textContent = "";
      }
    }
  }

  #onBuiltinToolsListChange(event: Event) {
    if (!this.#isOwner || !(event.target instanceof HTMLInputElement)) return;
    const input = event.target;
    const toolId = input.dataset.toolId;
    if (!toolId) return;

    const current = this.#draftBuiltinTools.get(toolId);
    if (!current) return;

    if (input.hasAttribute("data-builtin-tool-enabled")) {
      this.#draftBuiltinTools.set(toolId, {
        ...current,
        enabled: input.checked,
      });
    } else if (input.type === "radio" && input.checked) {
      const exposure = input.value as BuiltinToolExposure;
      if (exposure === "direct" || exposure === "codemode") {
        this.#draftBuiltinTools.set(toolId, {
          ...current,
          exposure,
        });
      }
    }

    this.#builtinToolsStatusNotice = "";
    this.#renderBuiltinTools();
  }

  async #onSaveBuiltinTools(event: SubmitEvent) {
    event.preventDefault();
    if (!this.#isOwner || !this.#detail || this.#savingBuiltinTools) return;
    if (!this.#hasBuiltinToolsDraftChanges()) return;

    const payload: Record<string, BuiltinToolConfig> = {};
    for (const tool of this.#detail.builtinTools) {
      const draft = this.#draftBuiltinTools.get(tool.id);
      if (draft) {
        payload[tool.id] = {
          enabled: draft.enabled,
          exposure: draft.exposure,
        };
      }
    }

    this.#savingBuiltinTools = true;
    this.#builtinToolsStatusNotice = "正在保存内置工具配置…";
    this.#renderBuiltinTools();

    try {
      const { settings } = await apiClient.updateProjectSettings(this.#projectId, {
        builtinTools: payload,
      });
      if (this.#detail) {
        this.#detail = { ...this.#detail, settings };
      }
      this.#resetBuiltinToolsDraftFromDetail();
      this.#builtinToolsStatusNotice = "内置工具配置已保存。";
      this.#renderBuiltinTools();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      this.#builtinToolsStatusNotice =
        error instanceof ApiError ? error.message : "保存内置工具配置失败，请重试。";
      this.#renderBuiltinTools();
    } finally {
      this.#savingBuiltinTools = false;
      this.#renderBuiltinTools();
    }
  }

  #renderGrantMcpOptions() {
    const select = this.#grantMcpSelect;
    const selectField = this.#grantMcpSelectField;
    const emptyHint = this.#grantMcpEmptyHint;
    const submitBtn = this.#grantMcpSubmitBtn;
    if (!select) return;

    const grantedIds = new Set((this.#detail?.mcpGrants ?? []).map((item) => item.mcpServerId));
    const candidates = this.#userMcpServers.filter((server) => !grantedIds.has(server.id));
    const available = candidates.filter((server) => !server.authRequired || server.oauthConnected);

    const hasAny = candidates.length > 0;
    if (selectField) selectField.hidden = !hasAny;
    if (emptyHint) {
      emptyHint.hidden = hasAny;
      emptyHint.textContent =
        this.#userMcpServers.length === 0
          ? "你还没有添加任何 MCP 服务器，请先前往工作台添加后再授权给此项目。"
          : "你名下的所有 MCP 服务器均已授权给此项目。";
    }
    if (submitBtn) {
      submitBtn.hidden = !hasAny;
      submitBtn.disabled = available.length === 0;
    }
    if (!hasAny) {
      select.replaceChildren();
      return;
    }

    const options = candidates.map((server) => {
      const opt = document.createElement("option");
      opt.value = server.id;
      const needsOAuth = server.authRequired && !server.oauthConnected;
      opt.disabled = needsOAuth;
      const toolInfo =
        server.toolsSyncedAt !== null ? `${server.toolCount} 个工具` : "尚未同步工具";
      opt.textContent = needsOAuth
        ? `${server.name} (${server.url}) · 需先在工作台完成 OAuth`
        : `${server.name} (${toolInfo}) · ${server.url}`;
      return opt;
    });

    select.replaceChildren(...options);
    const firstEnabled = options.find((opt) => !opt.disabled);
    if (firstEnabled) select.value = firstEnabled.value;
  }

  #renderMcpGrants() {
    const list = this.#mcpGrantsList;
    const template = this.#mcpGrantTemplate;
    const detail = this.#detail;
    if (!list || !template || !detail) return;

    const currentUserId = this.#me?.id;
    const nodes = detail.mcpGrants.map((grant) => {
      const fragment = template.content.cloneNode(true) as DocumentFragment;
      const aliasEl = fragment.querySelector<HTMLElement>("[data-mcp-alias]");
      const ownerEl = fragment.querySelector<HTMLElement>("[data-mcp-owner]");
      const toolsEl = fragment.querySelector<HTMLElement>("[data-mcp-tools]");
      const detailEl = fragment.querySelector<HTMLElement>("[data-mcp-detail]");
      const revokeBtn = fragment.querySelector<HTMLButtonElement>(
        'button[data-action="revoke-mcp"]',
      );

      if (aliasEl) aliasEl.textContent = grant.namespace;
      if (ownerEl) ownerEl.textContent = `授权人：${grant.grantedByName}`;
      if (toolsEl) toolsEl.textContent = `${grant.toolCount} 个工具`;
      if (detailEl) {
        const parts = [grant.url, `授权于 ${formatDateTime(grant.createdAt)}`];
        if (grant.authRequired && !grant.oauthConnected) parts.push("待授权人完成 OAuth 登录");
        if (grant.lastError) parts.push(`连接提示：${grant.lastError}`);
        detailEl.textContent = parts.join(" · ");
      }
      if (revokeBtn) {
        revokeBtn.dataset.grantId = grant.id;
        revokeBtn.hidden = !this.#isOwner && grant.grantedBy !== currentUserId;
      }
      return fragment;
    });

    list.replaceChildren(...nodes);
    if (this.#mcpGrantsStatus) {
      this.#mcpGrantsStatus.textContent =
        detail.mcpGrants.length === 0
          ? "暂未授权任何远程 MCP 服务器，点击右上角 + 授权你名下的 MCP。"
          : "";
    }
  }

  #renderMembers(signal: AbortSignal) {
    const list = this.#memberList;
    const template = this.#memberTemplate;
    const detail = this.#detail;
    if (!list || !template || !detail) return;

    const nodes = detail.members.map((member) => {
      const fragment = template.content.cloneNode(true) as DocumentFragment;
      const nameEl = fragment.querySelector<HTMLElement>("[data-member-name]");
      const roleEl = fragment.querySelector<HTMLElement>("[data-member-role]");
      const emailEl = fragment.querySelector<HTMLElement>("[data-member-email]");
      const fallback = fragment.querySelector<HTMLElement>("[data-avatar-fallback]");
      const img = fragment.querySelector<HTMLImageElement>("[data-avatar-image]");
      const removeBtn = fragment.querySelector<HTMLButtonElement>(
        'button[data-action="remove-member"]',
      );

      const displayName = member.name || member.userId;
      if (nameEl) nameEl.textContent = displayName;
      if (roleEl) {
        const isOwner = member.role === "owner";
        roleEl.textContent = isOwner ? "Owner" : "Member";
        if (!isOwner) roleEl.classList.add("neutral");
      }
      if (emailEl) {
        emailEl.textContent = [
          member.email ?? member.userId,
          `加入于 ${formatDateTime(member.joinedAt)}`,
        ]
          .filter(Boolean)
          .join(" · ");
      }

      if (fallback) {
        fallback.textContent = [...displayName.trim()][0]?.toUpperCase() ?? "?";
      }
      const safeAvatar = parseAvatarUrl(member.image);
      if (img && safeAvatar) {
        img.addEventListener(
          "load",
          () => {
            if (fallback) fallback.hidden = true;
            img.hidden = false;
          },
          { once: true, signal },
        );
        img.src = safeAvatar;
        if (img.complete && img.naturalWidth > 0) {
          if (fallback) fallback.hidden = true;
          img.hidden = false;
        }
      }

      if (removeBtn && this.#isOwner && member.role !== "owner") {
        removeBtn.hidden = false;
        removeBtn.dataset.userId = member.userId;
      }
      return fragment;
    });

    list.replaceChildren(...nodes);
  }

  async #onRename(event: SubmitEvent) {
    event.preventDefault();
    if (!this.#isOwner || !this.#renameForm) return;
    const name = String(new FormData(this.#renameForm).get("name") ?? "").trim();
    if (!name) return;

    const btn = this.#renameForm.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (btn) btn.disabled = true;
    if (this.#renameStatus) this.#renameStatus.textContent = "";

    try {
      const { project } = await apiClient.renameProject(this.#projectId, name);
      if (this.#detail) {
        this.#detail = {
          ...this.#detail,
          project: {
            ...this.#detail.project,
            name: project.name,
            updated_at: project.updated_at,
          },
        };
        if (this.#pageTitle) this.#pageTitle.textContent = `${project.name} · 设置`;
        document.title = `设置 · ${project.name} · Zhexin Cloud`;
      }
      if (this.#renameStatus) this.#renameStatus.textContent = "已保存。";
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      if (this.#renameStatus) {
        this.#renameStatus.textContent =
          error instanceof ApiError ? error.message : "保存失败，请重试。";
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async #onSaveAgent(event: SubmitEvent) {
    event.preventDefault();
    if (!this.#isOwner || !this.#agentForm) return;

    const formData = new FormData(this.#agentForm);
    const rawPrompt = String(formData.get("systemPrompt") ?? "");
    const systemPrompt = rawPrompt.trim().length > 0 ? rawPrompt : null;

    const btn = this.#agentForm.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (btn) btn.disabled = true;
    if (this.#agentStatus) this.#agentStatus.textContent = "";

    try {
      const { settings } = await apiClient.updateProjectSettings(this.#projectId, {
        systemPrompt,
      });
      if (this.#detail) {
        this.#detail = { ...this.#detail, settings };
      }
      if (this.#agentStatus) this.#agentStatus.textContent = "提示词已保存。";
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      if (this.#agentStatus) {
        this.#agentStatus.textContent =
          error instanceof ApiError ? error.message : "保存提示词失败，请重试。";
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async #onBindCredential(event: SubmitEvent) {
    event.preventDefault();
    if (!this.#isOwner || !this.#bindCredForm) return;
    const credentialId = String(new FormData(this.#bindCredForm).get("credentialId") ?? "");
    const selected = this.#userCredentials.find((cred) => cred.id === credentialId);
    if (!selected) return;

    const btn = this.#bindSubmitBtn;
    if (btn) btn.disabled = true;
    if (this.#bindCredError) this.#bindCredError.hidden = true;

    try {
      const { credential } = await apiClient.bindProjectCredential(
        this.#projectId,
        selected.provider,
        selected.id,
      );
      if (this.#detail) {
        const others = this.#detail.credentials.filter((c) => c.provider !== selected.provider);
        this.#detail = { ...this.#detail, credentials: [...others, credential] };
        this.#renderProviderBindings();
        this.#renderScopedModels();
      }
      this.#bindCredDialog?.hidePopover();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      if (this.#bindCredError) {
        this.#bindCredError.textContent =
          error instanceof ApiError ? error.message : "授权凭证失败。";
        this.#bindCredError.hidden = false;
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async #onGrantMcp(event: SubmitEvent) {
    event.preventDefault();
    if (!this.#grantMcpForm) return;
    const mcpServerId = String(new FormData(this.#grantMcpForm).get("mcpServerId") ?? "");
    if (!mcpServerId) return;

    const btn = this.#grantMcpSubmitBtn;
    if (btn) btn.disabled = true;
    if (this.#grantMcpError) {
      this.#grantMcpError.hidden = true;
      this.#grantMcpError.textContent = "";
    }

    try {
      const { grant } = await apiClient.grantProjectMcpServer(this.#projectId, mcpServerId);
      if (this.#detail) {
        const nextGrants = [...this.#detail.mcpGrants, grant].toSorted((a, b) =>
          a.alias.localeCompare(b.alias),
        );
        this.#detail = { ...this.#detail, mcpGrants: nextGrants };
        this.#renderMcpGrants();
        this.#renderGrantMcpOptions();
      }
      this.#grantMcpDialog?.hidePopover();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      if (this.#grantMcpError) {
        this.#grantMcpError.textContent =
          error instanceof ApiError ? error.message : "授权 MCP 服务器失败。";
        this.#grantMcpError.hidden = false;
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async #onAddMember(event: SubmitEvent) {
    event.preventDefault();
    if (!this.#isOwner || !this.#addMemberForm || !this.#controller) return;
    const emailInput = this.#addMemberForm.querySelector<HTMLInputElement>("#member-email");
    const email = String(new FormData(this.#addMemberForm).get("email") ?? "").trim();
    if (!email) return;

    const btn = this.#addMemberForm.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (btn) btn.disabled = true;
    emailInput?.removeAttribute("aria-invalid");
    if (this.#addMemberError) this.#addMemberError.hidden = true;

    try {
      await apiClient.addProjectMember(this.#projectId, email);
      this.#addMemberForm.reset();
      const fresh = await apiClient.getProject(this.#projectId, this.#controller.signal);
      this.#detail = fresh;
      this.#renderMembers(this.#controller.signal);
      this.#addMemberDialog?.hidePopover();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      emailInput?.setAttribute("aria-invalid", "true");
      if (this.#addMemberError) {
        this.#addMemberError.textContent =
          error instanceof ApiError
            ? error.message === "User not found"
              ? "未找到该邮箱对应的账户，请确认对方已登录过 Zhexin Cloud。"
              : error.message
            : "添加成员失败。";
        this.#addMemberError.hidden = false;
      }
      emailInput?.focus();
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async #onClick(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>("button[data-action]");
    if (!button || button.disabled || !this.#controller) return;

    switch (button.dataset.action) {
      case "filter-model-provider": {
        const providerId = button.dataset.providerId;
        if (!providerId || providerId === this.#modelsProviderFilter) return;
        this.#modelsProviderFilter = providerId;
        if (this.#modelsProviderTabs) {
          for (const chip of this.#modelsProviderTabs.querySelectorAll<HTMLButtonElement>(
            'button[data-action="filter-model-provider"]',
          )) {
            chip.setAttribute("aria-pressed", String(chip.dataset.providerId === providerId));
          }
        }
        this.#renderModelsList();
        break;
      }
      case "filter-model-status": {
        const status = button.dataset.status as ModelStatusFilter | undefined;
        if (!status || status === this.#modelsStatusFilter) return;
        this.#modelsStatusFilter = status;
        this.#renderModelsStatusTabs();
        this.#renderModelsList();
        break;
      }
      case "set-default-model": {
        const providerId = button.dataset.providerId;
        const modelId = button.dataset.modelId;
        if (!providerId || !modelId) return;
        await this.#onSetDefaultModel(providerId, modelId);
        break;
      }
      case "clear-default-model": {
        await this.#onClearDefaultModel();
        break;
      }
      case "discard-models-changes": {
        this.#resetModelsDraftFromDetail();
        this.#renderScopedModels();
        break;
      }
      case "save-models": {
        await this.#onSaveModels();
        break;
      }
      case "discard-builtin-tools-changes": {
        this.#resetBuiltinToolsDraftFromDetail();
        this.#renderBuiltinTools();
        break;
      }
      case "unbind-credential": {
        const providerId = button.dataset.providerId;
        if (!providerId) return;

        button.disabled = true;
        if (this.#credsStatus) this.#credsStatus.textContent = "";
        try {
          await apiClient.unbindProjectCredential(this.#projectId, providerId);
          if (this.#detail) {
            this.#detail = {
              ...this.#detail,
              credentials: this.#detail.credentials.filter((c) => c.provider !== providerId),
            };
            this.#renderProviderBindings();
            this.#renderScopedModels();
          }
        } catch (error) {
          if (error instanceof UnauthorizedError) return;
          if (this.#credsStatus) {
            this.#credsStatus.textContent =
              error instanceof ApiError ? error.message : "解绑凭证失败。";
          }
          button.disabled = false;
        }
        break;
      }
      case "revoke-mcp": {
        const grantId = button.dataset.grantId;
        if (!grantId) return;

        button.disabled = true;
        if (this.#mcpGrantsStatus) this.#mcpGrantsStatus.textContent = "";
        try {
          await apiClient.revokeProjectMcpServer(this.#projectId, grantId);
          if (this.#detail) {
            this.#detail = {
              ...this.#detail,
              mcpGrants: this.#detail.mcpGrants.filter((item) => item.id !== grantId),
            };
            this.#renderMcpGrants();
            this.#renderGrantMcpOptions();
          }
        } catch (error) {
          if (error instanceof UnauthorizedError) return;
          if (this.#mcpGrantsStatus) {
            this.#mcpGrantsStatus.textContent =
              error instanceof ApiError ? error.message : "撤销 MCP 授权失败。";
          }
          button.disabled = false;
        }
        break;
      }

      case "open-env-grant-menu": {
        const fromKeyboard = this.#pointerMenuTrigger !== button;
        this.#pointerMenuTrigger = null;
        this.#openEnvGrantMenu(button, fromKeyboard);
        break;
      }

      case "edit-env-grant": {
        const grantId = button.dataset.grantId ?? this.#menuEnvGrantId ?? undefined;
        this.#envGrantMenu?.hidePopover();
        const grant = this.#detail?.envGrants.find((item) => item.id === grantId);
        if (!grant || !this.#editEnvGrantDialog || !this.#editEnvGrantForm) return;
        this.#editingEnvGrantId = grant.id;
        const aliasInput =
          this.#editEnvGrantForm.querySelector<HTMLInputElement>("#edit-env-alias-input");
        const cwdInput =
          this.#editEnvGrantForm.querySelector<HTMLInputElement>("#edit-env-cwd-input");
        if (aliasInput) aliasInput.value = grant.alias;
        if (cwdInput) cwdInput.value = grant.defaultCwd;
        if (this.#editEnvGrantError) {
          this.#editEnvGrantError.hidden = true;
          this.#editEnvGrantError.textContent = "";
        }
        this.#editEnvGrantDialog.showPopover();
        aliasInput?.focus();
        break;
      }

      case "revoke-env-grant": {
        const grantId = button.dataset.grantId ?? this.#menuEnvGrantId ?? undefined;
        this.#envGrantMenu?.hidePopover();
        if (!grantId) return;

        button.disabled = true;
        if (this.#envGrantsStatus) this.#envGrantsStatus.textContent = "";
        try {
          await apiClient.revokeProjectEnvGrant(this.#projectId, grantId);
          if (this.#detail) {
            const { defaultEnvGrantId: prevDefaultEnvGrantId, ...restSettings } =
              this.#detail.settings;
            const keepDefault =
              prevDefaultEnvGrantId !== undefined && prevDefaultEnvGrantId !== grantId;
            this.#detail = {
              ...this.#detail,
              envGrants: this.#detail.envGrants.filter((item) => item.id !== grantId),
              settings: {
                ...restSettings,
                ...(keepDefault ? { defaultEnvGrantId: prevDefaultEnvGrantId } : {}),
              },
            };
            this.#renderEnvGrants();
          }
        } catch (error) {
          if (error instanceof UnauthorizedError) return;
          if (this.#envGrantsStatus) {
            this.#envGrantsStatus.textContent =
              error instanceof ApiError ? error.message : "撤销执行环境授权失败。";
          }
        } finally {
          button.disabled = false;
        }
        break;
      }

      case "remove-member": {
        const userId = button.dataset.userId;
        if (!userId) return;

        button.disabled = true;
        if (this.#membersStatus) this.#membersStatus.textContent = "";
        try {
          await apiClient.removeProjectMember(this.#projectId, userId);
          if (this.#detail) {
            const nextEnvGrants = this.#detail.envGrants.filter((g) => g.grantedBy !== userId);
            const { defaultEnvGrantId: prevDefaultEnvGrantId, ...restSettings } =
              this.#detail.settings;
            const stillHasDefault =
              prevDefaultEnvGrantId !== undefined &&
              nextEnvGrants.some((g) => g.id === prevDefaultEnvGrantId);
            this.#detail = {
              ...this.#detail,
              members: this.#detail.members.filter((m) => m.userId !== userId),
              mcpGrants: this.#detail.mcpGrants.filter((g) => g.grantedBy !== userId),
              envGrants: nextEnvGrants,
              settings: {
                ...restSettings,
                ...(stillHasDefault ? { defaultEnvGrantId: prevDefaultEnvGrantId } : {}),
              },
            };
            this.#renderMembers(this.#controller.signal);
            this.#renderMcpGrants();
            this.#renderGrantMcpOptions();
            this.#renderEnvGrants();
          }
        } catch (error) {
          if (error instanceof UnauthorizedError) return;
          if (this.#membersStatus) {
            this.#membersStatus.textContent =
              error instanceof ApiError ? error.message : "移除成员失败。";
          }
          button.disabled = false;
        }
        break;
      }

      case "delete-project": {
        if (!this.#isOwner || !this.#deleteDialog) return;
        if (this.#deleteCopy) {
          this.#deleteCopy.textContent = `确认永久删除项目「${this.#detail?.project.name ?? ""}」及其全部对话记录？此操作不可撤销。`;
        }
        this.#deleteDialog.showPopover();
        break;
      }

      case "confirm-delete-project": {
        if (!this.#isOwner) return;
        button.disabled = true;
        try {
          await apiClient.deleteProject(this.#projectId);
          this.#deleteDialog?.hidePopover();
          location.replace("/");
        } catch (error) {
          if (error instanceof UnauthorizedError) return;
          this.#deleteDialog?.hidePopover();
          this.#setGlobalStatus(error instanceof ApiError ? error.message : "删除项目失败。");
        } finally {
          button.disabled = false;
        }
        break;
      }
    }
  }

  #renderGrantEnvOptions() {
    const select = this.#grantEnvHostSelect;
    const selectField = this.#grantEnvSelectField;
    const aliasField = this.#grantEnvAliasField;
    const cwdField = this.#grantEnvCwdField;
    const warning = this.#grantEnvWarning;
    const emptyHint = this.#grantEnvEmptyHint;
    const submitBtn = this.#grantEnvSubmitBtn;
    if (!select) return;

    const hasHosts = this.#userEnvHosts.length > 0;
    if (selectField) selectField.hidden = !hasHosts;
    if (aliasField) aliasField.hidden = !hasHosts;
    if (cwdField) cwdField.hidden = !hasHosts;
    if (warning) warning.hidden = !hasHosts;
    if (emptyHint) emptyHint.hidden = hasHosts;
    if (submitBtn) {
      submitBtn.hidden = !hasHosts;
      submitBtn.disabled = !hasHosts;
    }

    if (!hasHosts) {
      select.replaceChildren();
      return;
    }

    const options = this.#userEnvHosts.map((host) => {
      const opt = document.createElement("option");
      opt.value = host.id;
      const platform = [host.os, host.arch].filter(Boolean).join("/");
      const status = host.online ? "在线" : "离线";
      opt.textContent = platform
        ? `${host.name} (${status} · ${platform})`
        : `${host.name} (${status})`;
      return opt;
    });
    select.replaceChildren(...options);
    const firstHost = this.#userEnvHosts[0];
    if (firstHost) {
      select.value = firstHost.id;
      if (this.#grantEnvAliasInput && this.#grantEnvAliasInput.value.trim().length === 0) {
        this.#grantEnvAliasInput.value = firstHost.name;
      }
    }
  }

  #renderEnvGrants() {
    const list = this.#envGrantsList;
    const template = this.#envGrantTemplate;
    const detail = this.#detail;
    if (!list || !template || !detail) return;

    const currentUserId = this.#me?.id;
    const nodes = detail.envGrants.map((grant) => {
      const fragment = template.content.cloneNode(true) as DocumentFragment;
      const aliasEl = fragment.querySelector<HTMLElement>("[data-env-alias]");
      const onlineEl = fragment.querySelector<HTMLElement>("[data-env-online]");
      const ownerEl = fragment.querySelector<HTMLElement>("[data-env-owner]");
      const detailEl = fragment.querySelector<HTMLElement>("[data-env-detail]");
      const menuBtn = fragment.querySelector<HTMLButtonElement>(
        'button[data-action="open-env-grant-menu"]',
      );

      if (aliasEl) aliasEl.textContent = grant.alias;
      if (onlineEl) {
        onlineEl.textContent = grant.online ? "在线" : "离线";
        onlineEl.dataset.online = grant.online ? "true" : "false";
      }
      if (ownerEl) ownerEl.textContent = `授权人：${grant.grantedByName}`;
      if (detailEl) {
        const parts: string[] = [];
        if (grant.hostName && grant.hostName !== grant.alias) {
          parts.push(`机器：${grant.hostName}`);
        }
        if (grant.os || grant.arch) {
          parts.push([grant.os, grant.arch].filter(Boolean).join("/"));
        }
        parts.push(grant.defaultCwd ? `默认目录：${grant.defaultCwd}` : "默认目录：远端主目录");
        parts.push(`授权于 ${formatDateTime(grant.createdAt)}`);
        detailEl.textContent = parts.join(" · ");
      }

      const canManage = this.#isOwner || grant.grantedBy === currentUserId;
      if (menuBtn) {
        menuBtn.dataset.grantId = grant.id;
        menuBtn.hidden = !canManage;
      }
      return fragment;
    });

    list.replaceChildren(...nodes);
    if (this.#envGrantsStatus) {
      this.#envGrantsStatus.textContent =
        detail.envGrants.length === 0
          ? "暂未授权任何执行机器，点击右上角 + 授权你名下的机器。"
          : "";
    }

    const defaultRow = this.#envDefaultRow;
    const defaultSelect = this.#defaultEnvSelect;
    if (defaultRow && defaultSelect) {
      defaultRow.hidden = detail.envGrants.length === 0;
      const options: HTMLOptionElement[] = [];
      const noneOpt = document.createElement("option");
      noneOpt.value = "";
      noneOpt.textContent = "不使用（仅纯对话）";
      options.push(noneOpt);
      for (const grant of detail.envGrants) {
        const opt = document.createElement("option");
        opt.value = grant.id;
        opt.textContent = `${grant.alias}（${grant.online ? "在线" : "离线"}）`;
        options.push(opt);
      }
      defaultSelect.replaceChildren(...options);
      defaultSelect.value = detail.settings.defaultEnvGrantId ?? "";
      defaultSelect.disabled = !this.#isOwner;
    }
  }

  async #onGrantEnv(event: SubmitEvent) {
    event.preventDefault();
    const form = this.#grantEnvForm;
    if (!form) return;

    const formData = new FormData(form);
    const hostId = String(formData.get("hostId") ?? "").trim();
    const alias = String(formData.get("alias") ?? "").trim();
    const defaultCwd = String(formData.get("defaultCwd") ?? "").trim();
    if (!hostId || !alias) return;

    const btn = this.#grantEnvSubmitBtn;
    if (btn) btn.disabled = true;
    if (this.#grantEnvError) {
      this.#grantEnvError.hidden = true;
      this.#grantEnvError.textContent = "";
    }

    try {
      const { grant } = await apiClient.grantProjectEnv(this.#projectId, {
        hostId,
        alias,
        ...(defaultCwd.length > 0 ? { defaultCwd } : {}),
      });
      if (this.#detail) {
        this.#detail = {
          ...this.#detail,
          envGrants: [...this.#detail.envGrants, grant].toSorted((a, b) =>
            a.alias.localeCompare(b.alias),
          ),
        };
        this.#renderEnvGrants();
      }
      this.#grantEnvDialog?.hidePopover();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      if (this.#grantEnvError) {
        this.#grantEnvError.textContent =
          error instanceof ApiError ? error.message : "授权执行机器失败，请重试。";
        this.#grantEnvError.hidden = false;
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async #onSaveEditEnvGrant(event: SubmitEvent) {
    event.preventDefault();
    const grantId = this.#editingEnvGrantId;
    const form = this.#editEnvGrantForm;
    if (!grantId || !form) return;

    const formData = new FormData(form);
    const alias = String(formData.get("alias") ?? "").trim();
    const defaultCwd = String(formData.get("defaultCwd") ?? "").trim();
    if (!alias) return;

    const btn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (btn) btn.disabled = true;
    if (this.#editEnvGrantError) {
      this.#editEnvGrantError.hidden = true;
      this.#editEnvGrantError.textContent = "";
    }

    try {
      const { grant } = await apiClient.updateProjectEnvGrant(this.#projectId, grantId, {
        alias,
        defaultCwd,
      });
      if (this.#detail) {
        this.#detail = {
          ...this.#detail,
          envGrants: this.#detail.envGrants
            .map((item) =>
              item.id === grantId
                ? { ...item, alias: grant.alias, defaultCwd: grant.defaultCwd }
                : item,
            )
            .toSorted((a, b) => a.alias.localeCompare(b.alias)),
        };
        this.#renderEnvGrants();
      }
      this.#editEnvGrantDialog?.hidePopover();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      if (this.#editEnvGrantError) {
        this.#editEnvGrantError.textContent =
          error instanceof ApiError ? error.message : "保存修改失败，请重试。";
        this.#editEnvGrantError.hidden = false;
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async #onChangeDefaultEnv() {
    if (!this.#isOwner || !this.#defaultEnvSelect) return;
    const value = this.#defaultEnvSelect.value.trim();
    this.#defaultEnvSelect.disabled = true;
    if (this.#defaultEnvStatus) this.#defaultEnvStatus.textContent = "保存中…";

    try {
      const { settings } = await apiClient.updateProjectSettings(this.#projectId, {
        defaultEnvGrantId: value.length > 0 ? value : null,
      });
      if (this.#detail) {
        this.#detail = { ...this.#detail, settings };
      }
      if (this.#defaultEnvStatus) this.#defaultEnvStatus.textContent = "已保存。";
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      if (this.#defaultEnvStatus) {
        this.#defaultEnvStatus.textContent =
          error instanceof ApiError ? error.message : "保存默认执行环境失败。";
      }
      this.#defaultEnvSelect.value = this.#detail?.settings.defaultEnvGrantId ?? "";
    } finally {
      this.#defaultEnvSelect.disabled = !this.#isOwner;
    }
  }
}

if (!customElements.get("project-settings")) {
  customElements.define("project-settings", ProjectSettings);
}
