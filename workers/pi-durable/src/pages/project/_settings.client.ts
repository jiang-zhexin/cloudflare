import {
  apiClient,
  ApiError,
  UnauthorizedError,
  type EnabledModelRef,
  type ModelRef,
  type ProjectDetail,
  type ProviderCatalogItem,
  type UserCredential,
  type UserEnvHost,
  type UserMcpServer,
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
  getBoundProjectProvidersForType,
  getCatalogModelsForType,
  getModelThinkingLevels,
  isModelEnabledInSet,
  resolveDefaultProjectModel,
  type SettingsModelItem,
} from "@/client/models.ts";
import {
  BUILTIN_TOOLS_CATALOG,
  isBuiltinToolExposure,
  isBuiltinToolId,
  type BuiltinToolConfig,
  type BuiltinToolExposure,
  type BuiltinToolId,
} from "@/shared/builtin-tools.ts";
import {
  BUILTIN_SANDBOX_ENV_ID,
  isScopedModelType,
  SCOPED_MODEL_TYPES,
  THINKING_LEVELS,
  type ScopedModelType,
  type ThinkingLevel,
} from "@/shared/protocol.ts";

type ModelStatusFilter = "all" | "enabled" | "disabled";
type BuiltinToolMode = "disabled" | BuiltinToolExposure;

interface FilteredProviderGroup {
  readonly provider: ProviderCatalogItem;
  readonly models: readonly SettingsModelItem[];
}

interface ModelSectionState {
  draftScopeMode: "unrestricted" | "scoped";
  draftEnabledKeys: Set<string>;
  searchQuery: string;
  providerFilter: string;
  statusFilter: ModelStatusFilter;
  saving: boolean;
  statusNotice: string;
}

const MODEL_SECTION_LABELS: Readonly<Record<ScopedModelType, string>> = {
  chat: "语言模型",
  classifier: "决策模型",
  image: "生图模型",
};

function createInitialModelSectionState(): ModelSectionState {
  return {
    draftScopeMode: "unrestricted",
    draftEnabledKeys: new Set<string>(),
    searchQuery: "",
    providerFilter: "all",
    statusFilter: "all",
    saving: false,
    statusNotice: "",
  };
}

class ProjectSettings extends HTMLElement {
  #controller?: AbortController;
  #projectId = "";
  #detail: ProjectDetail | null = null;
  #providers: readonly ProviderCatalogItem[] = [];
  #providerSummaries: readonly { readonly id: string; readonly name: string }[] = [];
  #userCredentials: UserCredential[] = [];
  #userMcpServers: UserMcpServer[] = [];
  #userEnvHosts: UserEnvHost[] = [];
  #editingEnvGrantId: string | null = null;
  #envGrantMenuTrigger: HTMLButtonElement | null = null;
  #menuEnvGrantId: string | null = null;
  #pointerMenuTrigger: HTMLButtonElement | null = null;
  #enterMenuOnOpen = new WeakSet<HTMLElement>();

  #modelSections: Record<ScopedModelType, ModelSectionState> = {
    chat: createInitialModelSectionState(),
    classifier: createInitialModelSectionState(),
    image: createInitialModelSectionState(),
  };
  #draftDefaultThinkingLevel: ThinkingLevel = "off";
  #savingDefaultThinking = false;
  #defaultThinkingStatusNotice = "";
  #draftBuiltinTools = new Map<BuiltinToolId, BuiltinToolMode>();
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
  #getModelSectionEl(type: ScopedModelType) {
    return this.querySelector<HTMLElement>(`section[data-model-section="${type}"]`);
  }
  #getModelSectionTypeFromElement(el: Element | null): ScopedModelType | null {
    const raw = el?.closest<HTMLElement>("[data-model-section]")?.dataset.modelSection;
    return isScopedModelType(raw) ? raw : null;
  }
  #getModelSectionRefs(type: ScopedModelType) {
    const section = this.#getModelSectionEl(type);
    return {
      section,
      scopeBadge: section?.querySelector<HTMLElement>("[data-models-scope-badge]") ?? null,
      emptyState: section?.querySelector<HTMLElement>("[data-models-empty-state]") ?? null,
      panel: section?.querySelector<HTMLElement>("[data-models-panel]") ?? null,
      searchInput: section?.querySelector<HTMLInputElement>("[data-models-search]") ?? null,
      providerTabs: section?.querySelector<HTMLElement>("[data-models-provider-tabs]") ?? null,
      filterSummary: section?.querySelector<HTMLElement>("[data-models-filter-summary]") ?? null,
      list: section?.querySelector<HTMLElement>("[data-models-list]") ?? null,
      preservedNote: section?.querySelector<HTMLElement>("[data-models-preserved-note]") ?? null,
      status: section?.querySelector<HTMLElement>("[data-models-status]") ?? null,
      saveBtn:
        section?.querySelector<HTMLButtonElement>('button[data-action="save-models"]') ?? null,
      discardBtn:
        section?.querySelector<HTMLButtonElement>('button[data-action="discard-models-changes"]') ??
        null,
    };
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
  get #sandboxAliasEl() {
    return this.querySelector<HTMLElement>("[data-sandbox-alias]");
  }
  get #sandboxDetailEl() {
    return this.querySelector<HTMLElement>("[data-sandbox-detail]");
  }
  get #resetSandboxTrigger() {
    return this.querySelector<HTMLButtonElement>("[data-reset-sandbox-trigger]");
  }
  get #resetSandboxDialog() {
    return this.querySelector<HTMLDialogElement>("[data-reset-sandbox-dialog]");
  }
  get #resetSandboxError() {
    return this.querySelector<HTMLElement>("[data-reset-sandbox-error]");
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
    for (const type of SCOPED_MODEL_TYPES) {
      const refs = this.#getModelSectionRefs(type);
      refs.searchInput?.addEventListener(
        "input",
        (event) => {
          this.#modelSections[type].searchQuery = (
            event.currentTarget as HTMLInputElement
          ).value.trim();
          this.#renderModelsList(type);
        },
        { signal },
      );
      refs.list?.addEventListener("change", (event) => this.#onModelsListChange(type, event), {
        signal,
      });
    }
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
    this.#resetSandboxDialog?.addEventListener(
      "toggle",
      () => {
        if (this.#resetSandboxError) {
          this.#resetSandboxError.hidden = true;
          this.#resetSandboxError.textContent = "";
        }
      },
      { signal },
    );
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
      this.#providerSummaries = this.#readCompiledProviderSummaries();
      const [detail, providersRes, credsRes, mcpRes, envHostsRes] = await Promise.all([
        apiClient.getProject(this.#projectId, signal),
        apiClient.listProjectProviders(this.#projectId, { signal }),
        apiClient.listCredentials(signal),
        apiClient.listMcpServers(signal),
        apiClient.listEnvHosts(signal),
      ]);
      if (signal.aborted) return;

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

  #resetModelSectionDraftFromDetail(type: ScopedModelType) {
    const state = this.#modelSections[type];
    const saved = this.#detail?.settings.enabledModels;
    const savedSet = buildEnabledModelSet(saved, type);
    if (savedSet === null) {
      state.draftScopeMode = "unrestricted";
      state.draftEnabledKeys = new Set();
    } else {
      state.draftScopeMode = "scoped";
      state.draftEnabledKeys = new Set(savedSet);
    }
    state.statusNotice = "";
  }

  #resetModelsDraftFromDetail() {
    for (const type of SCOPED_MODEL_TYPES) {
      this.#resetModelSectionDraftFromDetail(type);
    }
  }

  #isDraftModelEnabled(type: ScopedModelType, providerId: string, modelId: string): boolean {
    const state = this.#modelSections[type];
    if (state.draftScopeMode === "unrestricted") return true;
    return state.draftEnabledKeys.has(encodeModelKey(providerId, modelId));
  }

  #materializeScopedDraft(type: ScopedModelType) {
    const state = this.#modelSections[type];
    if (state.draftScopeMode === "scoped") return;
    const next = new Set<string>();
    for (const { provider, models } of getBoundProjectProvidersForType(
      this.#providers,
      this.#detail,
      type,
    )) {
      for (const model of models) {
        next.add(encodeModelKey(provider.id, model.id));
      }
    }
    state.draftScopeMode = "scoped";
    state.draftEnabledKeys = next;
  }

  #collectBoundKeys(type: ScopedModelType): Set<string> {
    const keys = new Set<string>();
    for (const { provider, models } of getBoundProjectProvidersForType(
      this.#providers,
      this.#detail,
      type,
    )) {
      for (const model of models) {
        keys.add(encodeModelKey(provider.id, model.id));
      }
    }
    return keys;
  }

  #setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
    if (a.size !== b.size) return false;
    for (const item of a) {
      if (!b.has(item)) return false;
    }
    return true;
  }

  #isModelsDirty(type: ScopedModelType): boolean {
    const state = this.#modelSections[type];
    const savedSet = buildEnabledModelSet(this.#detail?.settings.enabledModels, type);
    if (savedSet === null) {
      if (state.draftScopeMode === "unrestricted") return false;
      const allBound = this.#collectBoundKeys(type);
      return !this.#setsEqual(state.draftEnabledKeys, allBound);
    }
    if (state.draftScopeMode === "unrestricted") return true;
    return !this.#setsEqual(state.draftEnabledKeys, savedSet);
  }

  #resolveSectionPayloadKeys(
    type: ScopedModelType,
    useDraft: boolean,
  ): { readonly keys: Set<string>; readonly isAllBoundWithoutPreserved: boolean } {
    const boundKeys = this.#collectBoundKeys(type);
    if (useDraft) {
      const state = this.#modelSections[type];
      if (state.draftScopeMode === "unrestricted") {
        return { keys: new Set(boundKeys), isAllBoundWithoutPreserved: true };
      }
      if (type === "chat" && state.draftEnabledKeys.size === 0) {
        return { keys: new Set(boundKeys), isAllBoundWithoutPreserved: true };
      }
      const keys = new Set(state.draftEnabledKeys);
      return {
        keys,
        isAllBoundWithoutPreserved: this.#setsEqual(keys, boundKeys),
      };
    }

    const savedSet = buildEnabledModelSet(this.#detail?.settings.enabledModels, type);
    if (savedSet === null) {
      return { keys: new Set(boundKeys), isAllBoundWithoutPreserved: true };
    }
    return {
      keys: new Set(savedSet),
      isAllBoundWithoutPreserved: this.#setsEqual(savedSet, boundKeys),
    };
  }

  #buildEnabledModelsPayload(savingType: ScopedModelType): EnabledModelRef[] | null {
    const byType = {} as Record<
      ScopedModelType,
      { readonly keys: Set<string>; readonly isAllBoundWithoutPreserved: boolean }
    >;
    for (const type of SCOPED_MODEL_TYPES) {
      byType[type] = this.#resolveSectionPayloadKeys(type, type === savingType);
    }

    if (SCOPED_MODEL_TYPES.every((type) => byType[type].isAllBoundWithoutPreserved)) {
      return null;
    }

    const ordered: EnabledModelRef[] = [];
    for (const type of SCOPED_MODEL_TYPES) {
      const targetKeys = byType[type].keys;
      const addedKeys = new Set<string>();
      for (const provider of this.#providers) {
        for (const model of getCatalogModelsForType(provider, type)) {
          const key = encodeModelKey(provider.id, model.id);
          if (targetKeys.has(key)) {
            ordered.push(
              type === "chat"
                ? {
                    provider: provider.id as ModelRef["provider"],
                    modelId: model.id,
                  }
                : {
                    provider: provider.id as ModelRef["provider"],
                    modelId: model.id,
                    type,
                  },
            );
            addedKeys.add(key);
          }
        }
      }
      for (const key of targetKeys) {
        if (addedKeys.has(key)) continue;
        const parsed = decodeModelKey(key);
        if (parsed) {
          ordered.push(type === "chat" ? parsed : { ...parsed, type });
        }
      }
    }
    return ordered.length === 0 ? null : ordered;
  }

  #getFilteredModelGroups(type: ScopedModelType): readonly FilteredProviderGroup[] {
    const state = this.#modelSections[type];
    const boundProviders = getBoundProjectProvidersForType(this.#providers, this.#detail, type);
    const query = state.searchQuery.toLowerCase();
    const groups: FilteredProviderGroup[] = [];

    for (const { provider, models } of boundProviders) {
      if (state.providerFilter !== "all" && provider.id !== state.providerFilter) {
        continue;
      }
      const providerMatchesQuery =
        query.length > 0 &&
        (provider.name.toLowerCase().includes(query) || provider.id.toLowerCase().includes(query));

      const matchedModels = models.filter((model) => {
        const enabled = this.#isDraftModelEnabled(type, provider.id, model.id);
        if (state.statusFilter === "enabled" && !enabled) return false;
        if (state.statusFilter === "disabled" && enabled) return false;
        if (query.length === 0 || providerMatchesQuery) return true;
        return model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query);
      });

      if (matchedModels.length > 0) {
        groups.push({ provider, models: matchedModels });
      }
    }
    return groups;
  }

  #renderModelSection(type: ScopedModelType) {
    const state = this.#modelSections[type];
    const refs = this.#getModelSectionRefs(type);
    const boundProviders = getBoundProjectProvidersForType(this.#providers, this.#detail, type);
    const hasBound = boundProviders.length > 0;

    if (
      state.providerFilter !== "all" &&
      !boundProviders.some((item) => item.provider.id === state.providerFilter)
    ) {
      state.providerFilter = "all";
    }

    if (refs.emptyState) refs.emptyState.hidden = hasBound;
    if (refs.panel) refs.panel.hidden = !hasBound;

    if (!hasBound) {
      const hasAnyCredential = (this.#detail?.credentials.length ?? 0) > 0;
      if (type === "chat" && refs.emptyState) {
        const lead = refs.emptyState.querySelector<HTMLElement>("[data-models-empty-lead]");
        if (lead) {
          lead.textContent = hasAnyCredential
            ? "当前已授权的凭证暂不提供语言模型，可在下方"
            : "暂未授权任何模型凭证，请先在下方";
        }
      }
      if (refs.scopeBadge) {
        refs.scopeBadge.textContent =
          type === "chat" && !hasAnyCredential ? "未授权凭证" : "暂无可用";
        refs.scopeBadge.className = "badge neutral scope-badge";
      }
      if (type === "chat") {
        this.#renderDefaultThinkingLevel();
      }
      return;
    }

    this.#renderModelsProviderTabs(type, boundProviders);
    this.#renderModelsStatusTabs(type);
    this.#renderModelsList(type);
    this.#syncModelsSummaryAndFooter(type);
    if (type === "chat") {
      this.#renderDefaultThinkingLevel();
    }
  }

  #renderScopedModels() {
    for (const type of SCOPED_MODEL_TYPES) {
      this.#renderModelSection(type);
    }
  }

  #renderModelsProviderTabs(
    type: ScopedModelType,
    boundProviders: readonly FilteredProviderGroup[],
  ) {
    const state = this.#modelSections[type];
    const container = this.#getModelSectionRefs(type).providerTabs;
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
        btn.setAttribute("aria-pressed", String(state.providerFilter === providerId));
      }
      return fragment;
    };

    const totalBound = boundProviders.reduce((sum, p) => sum + p.models.length, 0);
    const totalEnabled = boundProviders.reduce(
      (sum, p) =>
        sum + p.models.filter((m) => this.#isDraftModelEnabled(type, p.provider.id, m.id)).length,
      0,
    );

    const nodes: DocumentFragment[] = [makeChip("all", `全部 (${totalEnabled}/${totalBound})`)];
    for (const { provider, models } of boundProviders) {
      const enabledCount = models.filter((m) =>
        this.#isDraftModelEnabled(type, provider.id, m.id),
      ).length;
      nodes.push(makeChip(provider.id, `${provider.name} (${enabledCount}/${models.length})`));
    }
    container.replaceChildren(...nodes);
  }

  #renderModelsStatusTabs(type: ScopedModelType) {
    const state = this.#modelSections[type];
    const section = this.#getModelSectionEl(type);
    if (!section) return;
    for (const btn of section.querySelectorAll<HTMLButtonElement>(
      'button[data-action="filter-model-status"]',
    )) {
      btn.setAttribute("aria-pressed", String(btn.dataset.status === state.statusFilter));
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
    btn.disabled = this.#modelSections.chat.saving;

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

  #renderModelsList(type: ScopedModelType) {
    const refs = this.#getModelSectionRefs(type);
    const container = refs.list;
    const groupTemplate = this.#modelGroupTemplate;
    const itemTemplate = this.#modelItemTemplate;
    const tagTemplate = this.#modelTagTemplate;
    if (!container || !groupTemplate || !itemTemplate || !tagTemplate) return;

    const groups = this.#getFilteredModelGroups(type);
    if (groups.length === 0) {
      const empty = document.createElement("p");
      empty.className = "models-no-match";
      empty.textContent = "没有匹配当前筛选条件的模型。";
      container.replaceChildren(empty);
      this.#syncModelsSummaryAndFooter(type);
      return;
    }

    const isChat = type === "chat";
    const resolvedDefault = isChat
      ? resolveDefaultProjectModel(this.#providers, this.#detail)
      : undefined;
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
        const enabled = this.#isDraftModelEnabled(type, provider.id, model.id);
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
          if (isChat && key === defaultKey) {
            tags.push(makeTag(isExplicitDefault ? "默认" : "默认（自动）", "accent"));
          }
          if (model.reasoning) tags.push(makeTag("推理"));
          if (model.supportsImages) {
            tags.push(makeTag(type === "image" ? "图生图" : "图像"));
          }
          if (model.contextWindow !== undefined && model.contextWindow > 0) {
            tags.push(makeTag(formatContextWindow(model.contextWindow)));
          }
          tagsEl.replaceChildren(...tags);
        }
        if (defaultBtn) {
          if (isChat) {
            this.#syncRowDefaultButton(defaultBtn, provider.id, model.id, enabled);
          } else {
            defaultBtn.hidden = true;
          }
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
    this.#syncModelsSummaryAndFooter(type);
  }

  #syncModelsSummaryAndFooter(type: ScopedModelType) {
    const state = this.#modelSections[type];
    const refs = this.#getModelSectionRefs(type);
    const boundProviders = getBoundProjectProvidersForType(this.#providers, this.#detail, type);
    const boundProviderIds = new Set(boundProviders.map((p) => p.provider.id));

    let totalBound = 0;
    let enabledBound = 0;
    for (const { provider, models } of boundProviders) {
      totalBound += models.length;
      for (const model of models) {
        if (this.#isDraftModelEnabled(type, provider.id, model.id)) {
          enabledBound++;
        }
      }
    }

    const emptyMeansAll =
      type === "chat" && state.draftScopeMode === "scoped" && state.draftEnabledKeys.size === 0;

    if (refs.scopeBadge) {
      if (state.draftScopeMode === "unrestricted" || emptyMeansAll) {
        refs.scopeBadge.textContent = `全部启用 · ${totalBound}`;
        refs.scopeBadge.className = "badge neutral scope-badge";
      } else if (enabledBound === 0) {
        refs.scopeBadge.textContent = `已禁用 · 0 / ${totalBound}`;
        refs.scopeBadge.className = "badge neutral scope-badge";
      } else {
        refs.scopeBadge.textContent = `已启用 ${enabledBound} / ${totalBound}`;
        refs.scopeBadge.className = "badge scope-badge";
      }
    }

    // Sync provider tabs counts in place without rebuilding focus.
    if (refs.providerTabs && !refs.providerTabs.hidden) {
      for (const btn of refs.providerTabs.querySelectorAll<HTMLButtonElement>(
        'button[data-action="filter-model-provider"]',
      )) {
        const pid = btn.dataset.providerId;
        if (pid === "all") {
          btn.textContent = `全部 (${enabledBound}/${totalBound})`;
        } else if (pid) {
          const entry = boundProviders.find((p) => p.provider.id === pid);
          if (entry) {
            const count = entry.models.filter((m) =>
              this.#isDraftModelEnabled(type, entry.provider.id, m.id),
            ).length;
            btn.textContent = `${entry.provider.name} (${count}/${entry.models.length})`;
          }
        }
      }
    }

    // Sync visible filter summary.
    if (refs.filterSummary && refs.list) {
      const visibleBoxes = refs.list.querySelectorAll<HTMLInputElement>("input[data-model-toggle]");
      let visibleEnabled = 0;
      for (const box of visibleBoxes) {
        if (box.checked) visibleEnabled++;
      }
      const hasFilter =
        state.searchQuery.length > 0 ||
        state.providerFilter !== "all" ||
        state.statusFilter !== "all";
      refs.filterSummary.textContent = hasFilter
        ? `当前筛选 ${visibleBoxes.length} / ${totalBound} 个模型（已启用 ${visibleEnabled} 个）`
        : `共 ${totalBound} 个模型，已启用 ${enabledBound} 个`;
    }

    // Note any preserved entries for unbound providers.
    if (refs.preservedNote) {
      let preservedCount = 0;
      if (state.draftScopeMode === "scoped") {
        for (const key of state.draftEnabledKeys) {
          const parsed = decodeModelKey(key);
          if (parsed && !boundProviderIds.has(parsed.provider)) {
            preservedCount++;
          }
        }
      }
      if (preservedCount > 0) {
        refs.preservedNote.textContent = `另保留 ${preservedCount} 个当前未授权提供商的模型配置。`;
        refs.preservedNote.hidden = false;
      } else {
        refs.preservedNote.hidden = true;
        refs.preservedNote.textContent = "";
      }
    }

    const dirty = this.#isModelsDirty(type);
    const defaultModel = type === "chat" ? this.#detail?.settings.defaultModel : undefined;
    const defaultWillBeCleared =
      dirty &&
      !emptyMeansAll &&
      defaultModel !== undefined &&
      !this.#isDraftModelEnabled("chat", defaultModel.provider, defaultModel.modelId);

    if (refs.saveBtn) {
      refs.saveBtn.disabled = !this.#isOwner || state.saving || !dirty;
    }
    if (refs.discardBtn) {
      refs.discardBtn.hidden = !this.#isOwner || !dirty;
      refs.discardBtn.disabled = state.saving;
    }
    if (type === "chat" && refs.list) {
      for (const btn of refs.list.querySelectorAll<HTMLButtonElement>("[data-model-default-btn]")) {
        btn.disabled = state.saving;
      }
    }
    if (refs.status) {
      const label = MODEL_SECTION_LABELS[type];
      if (state.statusNotice) {
        refs.status.textContent = state.statusNotice;
      } else if (emptyMeansAll) {
        refs.status.textContent = `未勾选任何${label}，保存后将默认启用全部${label}。`;
      } else if (defaultWillBeCleared) {
        refs.status.textContent = "有未保存的更改（保存后将清除已禁用的默认模型）。";
      } else if (dirty) {
        refs.status.textContent = "有未保存的更改。";
      } else {
        refs.status.textContent = "";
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

  #onModelsListChange(type: ScopedModelType, event: Event) {
    if (!this.#isOwner) return;
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.type !== "checkbox") return;

    const state = this.#modelSections[type];
    state.statusNotice = "";
    const groupEl = target.closest(".model-provider-group");

    if (target.hasAttribute("data-model-toggle")) {
      const key = target.dataset.modelKey;
      const providerId = target.dataset.providerId;
      const modelId = target.dataset.modelId;
      if (!key || !providerId || !modelId) return;
      this.#materializeScopedDraft(type);
      if (target.checked) {
        state.draftEnabledKeys.add(key);
      } else {
        state.draftEnabledKeys.delete(key);
      }
      if (type === "chat") {
        const rowBtn = target
          .closest(".model-row")
          ?.querySelector<HTMLButtonElement>("[data-model-default-btn]");
        if (rowBtn) {
          this.#syncRowDefaultButton(rowBtn, providerId, modelId, target.checked);
        }
      }
      if (groupEl) this.#syncProviderGroupHeader(groupEl);
      this.#syncModelsSummaryAndFooter(type);
      return;
    }

    if (target.hasAttribute("data-provider-toggle") && groupEl) {
      const nextChecked = target.checked;
      this.#materializeScopedDraft(type);
      const boxes = groupEl.querySelectorAll<HTMLInputElement>("input[data-model-toggle]");
      for (const box of boxes) {
        const key = box.dataset.modelKey;
        const providerId = box.dataset.providerId;
        const modelId = box.dataset.modelId;
        if (!key || !providerId || !modelId) continue;
        box.checked = nextChecked;
        if (nextChecked) {
          state.draftEnabledKeys.add(key);
        } else {
          state.draftEnabledKeys.delete(key);
        }
        if (type === "chat") {
          const rowBtn = box
            .closest(".model-row")
            ?.querySelector<HTMLButtonElement>("[data-model-default-btn]");
          if (rowBtn) {
            this.#syncRowDefaultButton(rowBtn, providerId, modelId, nextChecked);
          }
        }
      }
      this.#syncProviderGroupHeader(groupEl);
      this.#syncModelsSummaryAndFooter(type);
    }
  }

  async #onSaveModels(type: ScopedModelType) {
    const state = this.#modelSections[type];
    if (!this.#isOwner || state.saving || !this.#isModelsDirty(type)) return;

    const dirtyBeforeSave = new Set<ScopedModelType>(
      SCOPED_MODEL_TYPES.filter(
        (candidate) => candidate !== type && this.#isModelsDirty(candidate),
      ),
    );

    state.saving = true;
    state.statusNotice = "";
    this.#syncModelsSummaryAndFooter(type);

    try {
      const enabledModelsPayload = this.#buildEnabledModelsPayload(type);
      const { settings } = await apiClient.updateProjectSettings(this.#projectId, {
        enabledModels: enabledModelsPayload,
      });
      if (this.#detail) {
        this.#detail = { ...this.#detail, settings };
      }
      for (const candidate of SCOPED_MODEL_TYPES) {
        if (candidate === type || !dirtyBeforeSave.has(candidate)) {
          this.#resetModelSectionDraftFromDetail(candidate);
        }
      }
      state.statusNotice = `${MODEL_SECTION_LABELS[type]}配置已保存。`;
      this.#renderScopedModels();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      state.statusNotice =
        error instanceof ApiError
          ? error.message
          : `保存${MODEL_SECTION_LABELS[type]}失败，请重试。`;
      this.#syncModelsSummaryAndFooter(type);
    } finally {
      state.saving = false;
      this.#syncModelsSummaryAndFooter(type);
    }
  }

  async #onSetDefaultModel(providerId: string, modelId: string) {
    const state = this.#modelSections.chat;
    if (!this.#isOwner || state.saving || !this.#detail) return;
    if (!this.#isDraftModelEnabled("chat", providerId, modelId)) return;

    const dirtyBeforeSave = new Set<ScopedModelType>(
      SCOPED_MODEL_TYPES.filter(
        (candidate) => candidate !== "chat" && this.#isModelsDirty(candidate),
      ),
    );

    state.saving = true;
    state.statusNotice = "";
    this.#syncModelsSummaryAndFooter("chat");

    try {
      const serverEnabledSet = buildEnabledModelSet(this.#detail.settings.enabledModels, "chat");
      const needsScopeSave =
        this.#isModelsDirty("chat") && !isModelEnabledInSet(serverEnabledSet, providerId, modelId);

      const defaultModel: ModelRef = {
        provider: providerId as ModelRef["provider"],
        modelId,
      };
      const { settings } = await apiClient.updateProjectSettings(this.#projectId, {
        defaultModel,
        ...(needsScopeSave ? { enabledModels: this.#buildEnabledModelsPayload("chat") } : {}),
      });
      this.#detail = { ...this.#detail, settings };
      if (needsScopeSave) {
        for (const candidate of SCOPED_MODEL_TYPES) {
          if (candidate === "chat" || !dirtyBeforeSave.has(candidate)) {
            this.#resetModelSectionDraftFromDetail(candidate);
          }
        }
      }
      const catalogEntry = findCatalogModel(this.#providers, providerId, modelId);
      const modelLabel = catalogEntry?.model.name ?? modelId;
      state.statusNotice = `已将「${modelLabel}」设为默认模型。`;
      if (needsScopeSave) {
        this.#renderScopedModels();
      } else {
        this.#renderModelsList("chat");
        this.#renderDefaultThinkingLevel();
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      state.statusNotice = error instanceof ApiError ? error.message : "设置默认模型失败，请重试。";
      this.#syncModelsSummaryAndFooter("chat");
    } finally {
      state.saving = false;
      this.#syncModelsSummaryAndFooter("chat");
    }
  }

  async #onClearDefaultModel() {
    const state = this.#modelSections.chat;
    if (!this.#isOwner || state.saving || !this.#detail) return;

    state.saving = true;
    state.statusNotice = "";
    this.#syncModelsSummaryAndFooter("chat");

    try {
      const { settings } = await apiClient.updateProjectSettings(this.#projectId, {
        defaultModel: null,
      });
      this.#detail = { ...this.#detail, settings };
      state.statusNotice = "已取消默认模型，将自动使用字母序首个可用模型。";
      this.#renderModelsList("chat");
      this.#renderDefaultThinkingLevel();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      state.statusNotice = error instanceof ApiError ? error.message : "取消默认模型失败，请重试。";
      this.#syncModelsSummaryAndFooter("chat");
    } finally {
      state.saving = false;
      this.#syncModelsSummaryAndFooter("chat");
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

  #readCompiledProviderSummaries(): readonly { readonly id: string; readonly name: string }[] {
    const raw = this.querySelector<HTMLScriptElement>(
      'script[type="application/json"][data-provider-summaries]',
    )?.textContent;
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (item): item is { readonly id: string; readonly name: string } =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as Record<string, unknown>).id === "string" &&
          typeof (item as Record<string, unknown>).name === "string",
      );
    } catch {
      return [];
    }
  }

  #providerName(providerId: string): string {
    return (
      this.#providerSummaries.find((p) => p.id === providerId)?.name ??
      this.#providers.find((p) => p.id === providerId)?.name ??
      providerId
    );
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
    const providerList =
      this.#providerSummaries.length > 0 ? this.#providerSummaries : this.#providers;
    for (const provider of providerList) {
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

  #savedBuiltinToolMode(tool: (typeof BUILTIN_TOOLS_CATALOG)[number]): BuiltinToolMode {
    const saved = this.#detail?.settings.builtinTools[tool.id];
    return (saved?.enabled ?? tool.defaultEnabled)
      ? (saved?.exposure ?? tool.defaultExposure)
      : "disabled";
  }

  #resetBuiltinToolsDraftFromDetail() {
    this.#draftBuiltinTools.clear();
    if (!this.#detail) return;
    for (const tool of BUILTIN_TOOLS_CATALOG) {
      this.#draftBuiltinTools.set(tool.id, this.#savedBuiltinToolMode(tool));
    }
    this.#builtinToolsStatusNotice = "";
  }

  #hasBuiltinToolsDraftChanges(): boolean {
    return BUILTIN_TOOLS_CATALOG.some((tool) => {
      const draft = this.#draftBuiltinTools.get(tool.id);
      return draft !== undefined && draft !== this.#savedBuiltinToolMode(tool);
    });
  }

  #renderBuiltinTools() {
    const list = this.#builtinToolsList;
    if (!list || !this.#detail) return;

    for (const row of list.querySelectorAll<HTMLLIElement>("[data-tool-id]")) {
      const toolId = row.dataset.toolId;
      if (toolId === undefined || !isBuiltinToolId(toolId)) continue;
      const mode = this.#draftBuiltinTools.get(toolId);
      const group = row.querySelector<HTMLFieldSetElement>("[data-builtin-tool-modes]");
      if (mode === undefined || !group) continue;

      group.disabled = !this.#isOwner || this.#savingBuiltinTools;
      for (const input of group.querySelectorAll<HTMLInputElement>('input[type="radio"]')) {
        input.checked = input.value === mode;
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
    if (!this.#isOwner || this.#savingBuiltinTools) return;
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.type !== "radio" || !input.checked) return;

    const toolId = input.closest<HTMLElement>("[data-tool-id]")?.dataset.toolId;
    if (toolId === undefined || !isBuiltinToolId(toolId)) return;
    const mode = input.value;
    if (mode !== "disabled" && !isBuiltinToolExposure(mode)) return;

    this.#draftBuiltinTools.set(toolId, mode);
    this.#builtinToolsStatusNotice = "";
    this.#renderBuiltinToolsFooter();
  }

  async #onSaveBuiltinTools(event: SubmitEvent) {
    event.preventDefault();
    if (!this.#isOwner || !this.#detail || this.#savingBuiltinTools) return;
    if (!this.#hasBuiltinToolsDraftChanges()) return;

    const savedTools = this.#detail.settings.builtinTools;
    const payload: Record<string, BuiltinToolConfig> = {};
    for (const tool of BUILTIN_TOOLS_CATALOG) {
      const mode = this.#draftBuiltinTools.get(tool.id);
      if (mode === undefined) continue;
      payload[tool.id] =
        mode === "disabled"
          ? { enabled: false, exposure: savedTools[tool.id]?.exposure ?? tool.defaultExposure }
          : { enabled: true, exposure: mode };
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
        revokeBtn.hidden = !this.#isOwner && grant.grantedBy !== detail.viewerId;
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
      const { providers } = await apiClient.listProjectProviders(this.#projectId);
      this.#providers = providers;
      if (this.#detail) {
        const others = this.#detail.credentials.filter((c) => c.provider !== selected.provider);
        this.#detail = { ...this.#detail, credentials: [...others, credential] };
        this.#renderProviderBindings();
        this.#renderBindCredentialOptions();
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
        const type = this.#getModelSectionTypeFromElement(button);
        const providerId = button.dataset.providerId;
        if (!type || !providerId) return;
        const state = this.#modelSections[type];
        if (providerId === state.providerFilter) return;
        state.providerFilter = providerId;
        const providerTabs = this.#getModelSectionRefs(type).providerTabs;
        if (providerTabs) {
          for (const chip of providerTabs.querySelectorAll<HTMLButtonElement>(
            'button[data-action="filter-model-provider"]',
          )) {
            chip.setAttribute("aria-pressed", String(chip.dataset.providerId === providerId));
          }
        }
        this.#renderModelsList(type);
        break;
      }
      case "filter-model-status": {
        const type = this.#getModelSectionTypeFromElement(button);
        const status = button.dataset.status as ModelStatusFilter | undefined;
        if (!type || !status) return;
        const state = this.#modelSections[type];
        if (status === state.statusFilter) return;
        state.statusFilter = status;
        this.#renderModelsStatusTabs(type);
        this.#renderModelsList(type);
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
        const type = this.#getModelSectionTypeFromElement(button);
        if (!type) return;
        this.#resetModelSectionDraftFromDetail(type);
        this.#renderModelSection(type);
        break;
      }
      case "save-models": {
        const type = this.#getModelSectionTypeFromElement(button);
        if (!type) return;
        await this.#onSaveModels(type);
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
          this.#providers = this.#providers.filter((p) => p.id !== providerId);
          if (this.#detail) {
            this.#detail = {
              ...this.#detail,
              credentials: this.#detail.credentials.filter((c) => c.provider !== providerId),
            };
            this.#renderProviderBindings();
            this.#renderBindCredentialOptions();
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

      case "confirm-reset-sandbox": {
        if (!this.#isOwner) return;
        button.disabled = true;
        if (this.#resetSandboxError) {
          this.#resetSandboxError.hidden = true;
          this.#resetSandboxError.textContent = "";
        }
        try {
          await apiClient.resetProjectSandbox(this.#projectId);
          this.#resetSandboxDialog?.hidePopover();
          if (this.#envGrantsStatus) {
            this.#envGrantsStatus.textContent = "项目云端沙盒已重置。";
          }
        } catch (error) {
          if (error instanceof UnauthorizedError) return;
          if (this.#resetSandboxError) {
            this.#resetSandboxError.textContent =
              error instanceof ApiError ? error.message : "重置云端沙盒失败，请重试。";
            this.#resetSandboxError.hidden = false;
          }
        } finally {
          button.disabled = false;
        }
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
            const stillValidDefault =
              prevDefaultEnvGrantId !== undefined &&
              (prevDefaultEnvGrantId === BUILTIN_SANDBOX_ENV_ID ||
                nextEnvGrants.some((g) => g.id === prevDefaultEnvGrantId));
            this.#detail = {
              ...this.#detail,
              members: this.#detail.members.filter((m) => m.userId !== userId),
              mcpGrants: this.#detail.mcpGrants.filter((g) => g.grantedBy !== userId),
              envGrants: nextEnvGrants,
              settings: {
                ...restSettings,
                ...(stillValidDefault ? { defaultEnvGrantId: prevDefaultEnvGrantId } : {}),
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

      const canManage = this.#isOwner || grant.grantedBy === detail.viewerId;
      if (menuBtn) {
        menuBtn.dataset.grantId = grant.id;
        menuBtn.hidden = !canManage;
      }
      return fragment;
    });

    if (this.#sandboxAliasEl) {
      this.#sandboxAliasEl.textContent = detail.sandbox.alias;
    }
    if (this.#sandboxDetailEl) {
      this.#sandboxDetailEl.textContent = `${detail.sandbox.hostName} (${detail.sandbox.os}/${detail.sandbox.arch}) · 默认目录：${detail.sandbox.defaultCwd}`;
    }
    if (this.#resetSandboxTrigger) {
      this.#resetSandboxTrigger.hidden = !this.#isOwner;
    }

    list.replaceChildren(...nodes);
    if (this.#envGrantsStatus) {
      this.#envGrantsStatus.textContent =
        detail.envGrants.length === 0
          ? "暂未授权额外远端执行机器，如需使用本地机器可点击右上角 + 授权。"
          : "";
    }

    const defaultRow = this.#envDefaultRow;
    const defaultSelect = this.#defaultEnvSelect;
    if (defaultRow && defaultSelect) {
      defaultRow.hidden = false;
      const options: HTMLOptionElement[] = [];
      const noneOpt = document.createElement("option");
      noneOpt.value = "";
      noneOpt.textContent = "不使用（仅纯对话）";
      options.push(noneOpt);
      const sandboxOpt = document.createElement("option");
      sandboxOpt.value = detail.sandbox.id;
      sandboxOpt.textContent = `${detail.sandbox.alias}（项目内置）`;
      options.push(sandboxOpt);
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
