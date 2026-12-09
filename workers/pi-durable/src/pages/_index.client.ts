import {
  apiClient,
  ApiError,
  UnauthorizedError,
  type CallbackOAuthCompleteInput,
  type CallbackOAuthStartInput,
  type CreateCredentialInput,
  type CreateMcpServerInput,
  type DeviceOAuthStartInput,
  type ProjectListItem,
  type UserCredential,
  type UserEnvHost,
  type UserMcpServer,
  type UserProfile,
} from "@/client/api.ts";
import { AUTH_ORIGIN, formatDateTime, parseAvatarUrl } from "@/client/config.ts";
import { copyCodeFromButton, highlightCodeElement } from "@/client/markdown/index.ts";

interface NavigatorUADataLike {
  readonly platform?: string;
  getHighEntropyValues?(hints: readonly string[]): Promise<{
    readonly platform?: string;
    readonly architecture?: string;
  }>;
}

interface PiEnvDownloadTarget {
  readonly href: string;
  readonly filename: string;
  readonly label: string;
}

async function detectPiEnvDownload(): Promise<PiEnvDownloadTarget> {
  const nav = navigator as Navigator & { readonly userAgentData?: NavigatorUADataLike };
  let rawPlatform = nav.userAgentData?.platform ?? "";
  let rawArch = "";

  try {
    const hints = await nav.userAgentData?.getHighEntropyValues?.(["platform", "architecture"]);
    if (hints?.platform) rawPlatform = hints.platform;
    if (hints?.architecture) rawArch = hints.architecture;
  } catch {
    // Fall back to userAgent / platform strings below.
  }

  const ua = navigator.userAgent;
  const fallbackPlatform = `${rawPlatform} ${navigator.platform ?? ""} ${ua}`.toLowerCase();
  const archSource = `${rawArch} ${ua} ${navigator.platform ?? ""}`.toLowerCase();

  let os: "android" | "darwin" | "linux" | "windows";
  if (fallbackPlatform.includes("android")) {
    os = "android";
  } else if (fallbackPlatform.includes("win")) {
    os = "windows";
  } else if (fallbackPlatform.includes("mac") || fallbackPlatform.includes("darwin")) {
    os = "darwin";
  } else {
    os = "linux";
  }

  let arch: "arm64" | "x64";
  const normalizedArch = rawArch.toLowerCase();
  if (normalizedArch === "arm" || normalizedArch === "arm64" || normalizedArch === "aarch64") {
    arch = "arm64";
  } else if (
    normalizedArch === "x86" ||
    normalizedArch === "x64" ||
    normalizedArch === "x86_64" ||
    normalizedArch === "amd64"
  ) {
    arch = "x64";
  } else if (os === "android") {
    arch = /x86_64|amd64|x64|x86/.test(archSource) ? "x64" : "arm64";
  } else if (os === "darwin") {
    arch = "arm64";
  } else {
    arch = /arm64|aarch64|\bwoa\b/.test(archSource) ? "arm64" : "x64";
  }

  const filename = os === "windows" ? "pi-env.exe" : "pi-env";
  const osLabel =
    os === "darwin"
      ? "macOS"
      : os === "windows"
        ? "Windows"
        : os === "android"
          ? "Android"
          : "Linux";
  const archLabel = arch === "arm64" ? "ARM64" : "x64";

  return {
    href: `/downloads/pi-env/pi-env-${os}-${arch}/${filename}`,
    filename,
    label: `${osLabel} ${archLabel}`,
  };
}

class WorkspaceHome extends HTMLElement {
  #controller?: AbortController;
  #oauthAbort: AbortController | undefined;
  #devicePollTimer: number | null = null;
  #deviceFlowActive = false;
  #credentials: UserCredential[] = [];
  #mcpServers: UserMcpServer[] = [];
  #envHosts: UserEnvHost[] = [];
  #projects: ProjectListItem[] = [];
  #editingCredentialId: string | null = null;
  #deletingCredentialId: string | null = null;
  #editingMcpServerId: string | null = null;
  #mcpEditRequestSeq = 0;
  #mcpSavedAuth: CreateMcpServerInput["config"]["authentication"]["kind"] | null = null;
  #deletingMcpServerId: string | null = null;
  #renamingEnvHostId: string | null = null;
  #deletingEnvHostId: string | null = null;
  #enrollingTargetHostId: string | null = null;
  #enrollPollTimer: number | null = null;
  #enrollRequestSeq = 0;
  #enrollBaselineIds = new Set<string>();
  #menuCredentialId: string | null = null;
  #menuMcpServerId: string | null = null;
  #menuEnvHostId: string | null = null;
  #credentialMenuTrigger: HTMLButtonElement | null = null;
  #mcpMenuTrigger: HTMLButtonElement | null = null;
  #envHostMenuTrigger: HTMLButtonElement | null = null;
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
  get #envHostMenu() {
    return this.querySelector<HTMLElement>("[data-env-host-menu]");
  }
  get #envHostsStatus() {
    return this.querySelector<HTMLElement>("[data-env-hosts-status]");
  }
  get #envHostList() {
    return this.querySelector<HTMLUListElement>("[data-env-host-list]");
  }
  get #envHostTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-env-host-template]");
  }
  get #enrollEnvDialog() {
    return this.querySelector<HTMLDialogElement>("[data-enroll-env-dialog]");
  }
  get #enrollEnvTitle() {
    return this.querySelector<HTMLElement>("[data-enroll-env-title]");
  }
  get #enrollEnvCommand() {
    return this.querySelector<HTMLElement>("[data-enroll-env-command]");
  }
  get #enrollEnvCopyBtn() {
    return this.querySelector<HTMLButtonElement>("[data-enroll-env-copy]");
  }
  get #enrollEnvHint() {
    return this.querySelector<HTMLElement>("[data-enroll-env-hint]");
  }
  get #enrollEnvError() {
    return this.querySelector<HTMLElement>("[data-enroll-env-error]");
  }
  get #enrollEnvRegenerateBtn() {
    return this.querySelector<HTMLButtonElement>("[data-enroll-env-regenerate]");
  }
  get #enrollEnvDownloadLink() {
    return this.querySelector<HTMLAnchorElement>("[data-env-download-link]");
  }
  get #renameEnvDialog() {
    return this.querySelector<HTMLDialogElement>("[data-rename-env-dialog]");
  }
  get #renameEnvForm() {
    return this.querySelector<HTMLFormElement>("[data-rename-env-form]");
  }
  get #renameEnvError() {
    return this.querySelector<HTMLElement>("[data-rename-env-error]");
  }
  get #deleteEnvDialog() {
    return this.querySelector<HTMLDialogElement>("[data-delete-env-dialog]");
  }
  get #deleteEnvCopy() {
    return this.querySelector<HTMLElement>("[data-delete-env-copy]");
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
  get #mcpOAuthAdvanced() {
    return this.querySelector<HTMLDetailsElement>("[data-mcp-oauth-advanced]");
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
  get #createNameInput() {
    return this.querySelector<HTMLInputElement>("#cred-name");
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
  get #createOAuthRadioLabel() {
    return this.querySelector<HTMLElement>("[data-create-oauth-radio-label]");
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
  get #createDeviceOAuthSection() {
    return this.querySelector<HTMLElement>("[data-create-device-oauth-section]");
  }
  get #createDeviceOAuthHint() {
    return this.querySelector<HTMLElement>("[data-device-oauth-hint]");
  }
  get #createDeviceEnterpriseField() {
    return this.querySelector<HTMLElement>("[data-device-enterprise-field]");
  }
  get #createDeviceEnterpriseInput() {
    return this.querySelector<HTMLInputElement>("#cred-enterprise-domain");
  }
  get #createDeviceOAuthPanel() {
    return this.querySelector<HTMLElement>("[data-device-oauth-panel]");
  }
  get #createDeviceOAuthCode() {
    return this.querySelector<HTMLElement>("[data-device-oauth-code]");
  }
  get #createDeviceOAuthLink() {
    return this.querySelector<HTMLAnchorElement>("[data-device-oauth-link]");
  }
  get #createDeviceOAuthStatus() {
    return this.querySelector<HTMLElement>("[data-device-oauth-status]");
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
  get #createOAuthDescription() {
    return this.querySelector<HTMLElement>("[data-create-oauth-description]");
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
        this.#createOAuthReady = false;
        this.#resetCreateOAuthPanel();
        if (this.#createOAuthRadio) this.#createOAuthRadio.checked = true;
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
          if (this.#createOAuthRadio) this.#createOAuthRadio.checked = true;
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
    this.#mcpForm?.addEventListener(
      "change",
      (event) => {
        if (event.target instanceof HTMLInputElement && event.target.name === "authentication") {
          this.#syncMcpAuthenticationFields();
        }
      },
      { signal },
    );
    this.#mcpDialog?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed") {
          this.#editingMcpServerId = null;
          this.#mcpForm?.reset();
          this.#mcpHeadersRows?.replaceChildren();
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
    this.#enrollEnvDialog?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed") {
          this.#enrollRequestSeq += 1;
          this.#stopEnrollPolling();
          this.#enrollingTargetHostId = null;
        }
      },
      { signal },
    );
    this.#renameEnvForm?.addEventListener("submit", (event) => void this.#onRenameEnvHost(event), {
      signal,
    });
    this.#renameEnvDialog?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed") {
          this.#renamingEnvHostId = null;
        }
      },
      { signal },
    );
    this.#deleteEnvDialog?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed") {
          this.#deletingEnvHostId = null;
        }
      },
      { signal },
    );
    this.#setupActionMenu(this.#credentialMenu, "credential", signal);
    this.#setupActionMenu(this.#mcpMenu, "mcp", signal);
    this.#setupActionMenu(this.#envHostMenu, "env", signal);
    this.addEventListener("pointerdown", (event) => this.#onPointerDown(event), { signal });
    this.addEventListener("keydown", (event) => this.#onKeyDown(event), { signal });
    document.addEventListener("focusin", (event) => this.#onDocumentFocusIn(event), { signal });
    this.addEventListener("click", (event) => void this.#onClick(event), { signal });

    void this.#applyDetectedEnvDownload(signal);
    void this.#load(signal);
  }

  async #applyDetectedEnvDownload(signal: AbortSignal) {
    const link = this.#enrollEnvDownloadLink;
    if (!link) return;
    const target = await detectPiEnvDownload();
    if (signal.aborted) return;
    link.href = target.href;
    link.download = target.filename;
    link.title = `下载 pi-env（${target.label}）`;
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

  #setupActionMenu(
    menu: HTMLElement | null,
    kind: "credential" | "mcp" | "env",
    signal: AbortSignal,
  ) {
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
        const trigger =
          kind === "credential"
            ? this.#credentialMenuTrigger
            : kind === "mcp"
              ? this.#mcpMenuTrigger
              : this.#envHostMenuTrigger;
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
        } else if (kind === "mcp") {
          this.#mcpMenuTrigger = null;
          this.#menuMcpServerId = null;
        } else {
          this.#envHostMenuTrigger = null;
          this.#menuEnvHostId = null;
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
    kind: "credential" | "mcp" | "env",
    trigger: HTMLButtonElement,
    targetId: string,
    enterMenu: boolean,
  ) {
    if (!menu) return;
    const currentTrigger =
      kind === "credential"
        ? this.#credentialMenuTrigger
        : kind === "mcp"
          ? this.#mcpMenuTrigger
          : this.#envHostMenuTrigger;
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
    } else if (kind === "mcp") {
      this.#mcpMenuTrigger = trigger;
      this.#menuMcpServerId = targetId;
    } else {
      this.#envHostMenuTrigger = trigger;
      this.#menuEnvHostId = targetId;
    }

    if (enterMenu) {
      this.#enterMenuOnOpen.add(menu);
    } else {
      this.#enterMenuOnOpen.delete(menu);
    }

    if (CSS.supports("position-area", "block-end") && !("source" in ToggleEvent.prototype)) {
      const anchorName =
        kind === "credential"
          ? "--cred-menu-anchor"
          : kind === "mcp"
            ? "--mcp-menu-anchor"
            : "--env-menu-anchor";
      trigger.style.setProperty("anchor-name", anchorName);
      menu.style.setProperty("position-anchor", anchorName);
    }

    (menu.showPopover as (options?: { source?: HTMLElement }) => void)({ source: trigger });
  }

  #onPointerDown(event: PointerEvent) {
    if (!(event.target instanceof Element)) return;
    const trigger = event.target.closest<HTMLButtonElement>(
      'button[data-action="open-credential-menu"], button[data-action="open-mcp-menu"], button[data-action="open-env-host-menu"]',
    );
    this.#pointerMenuTrigger = trigger;
  }

  #onKeyDown(event: KeyboardEvent) {
    if (event.key !== "ArrowDown" || !(event.target instanceof Element)) return;
    const trigger = event.target.closest<HTMLButtonElement>(
      'button[data-action="open-credential-menu"], button[data-action="open-mcp-menu"], button[data-action="open-env-host-menu"]',
    );
    if (!trigger) return;
    event.preventDefault();
    if (trigger.dataset.action === "open-credential-menu") {
      this.#openCredentialMenu(trigger, true);
    } else if (trigger.dataset.action === "open-mcp-menu") {
      this.#openMcpMenu(trigger, true);
    } else if (trigger.dataset.action === "open-env-host-menu") {
      this.#openEnvHostMenu(trigger, true);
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
    if (
      this.#envHostMenu?.matches(":popover-open") &&
      !this.#envHostMenu.contains(target) &&
      target !== this.#envHostMenuTrigger
    ) {
      this.#envHostMenu.hidePopover();
    }
  }

  #openEnvHostMenu(trigger: HTMLButtonElement, enterMenu: boolean) {
    const id = trigger.dataset.envHostId;
    const host = this.#envHosts.find((item) => item.id === id);
    const menu = this.#envHostMenu;
    if (!host || !menu) return;
    this.#openActionMenu(menu, "env", trigger, host.id, enterMenu);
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
    this.#stopEnrollPolling();
    this.#abortOAuthFlow();
    this.#controller?.abort();
  }

  #stopEnrollPolling() {
    if (this.#enrollPollTimer !== null) {
      window.clearInterval(this.#enrollPollTimer);
      this.#enrollPollTimer = null;
    }
  }

  #stopDeviceOAuthPolling() {
    if (this.#devicePollTimer !== null) {
      window.clearTimeout(this.#devicePollTimer);
      this.#devicePollTimer = null;
    }
    this.#deviceFlowActive = false;
  }

  #abortOAuthFlow() {
    this.#stopDeviceOAuthPolling();
    this.#oauthAbort?.abort();
    this.#oauthAbort = undefined;
  }

  #resetCreateOAuthPanel() {
    this.#stopDeviceOAuthPolling();
    if (this.#createOAuthLink) {
      this.#createOAuthLink.href = "#";
      this.#createOAuthLink.hidden = true;
    }
    if (this.#createOAuthStatus) this.#createOAuthStatus.textContent = "";
    if (this.#createOAuthCallbackInput) {
      this.#createOAuthCallbackInput.value = "";
      this.#createOAuthCallbackInput.required = false;
    }
    if (this.#createDeviceOAuthPanel) this.#createDeviceOAuthPanel.hidden = true;
    if (this.#createDeviceOAuthCode) this.#createDeviceOAuthCode.textContent = "";
    if (this.#createDeviceOAuthLink) {
      this.#createDeviceOAuthLink.href = "#";
      this.#createDeviceOAuthLink.hidden = true;
    }
    if (this.#createDeviceOAuthStatus) this.#createDeviceOAuthStatus.textContent = "";
    if (this.#createDeviceEnterpriseInput) this.#createDeviceEnterpriseInput.disabled = false;
  }

  #selectedProviderOption(): HTMLOptionElement | undefined {
    return this.#providerSelect?.selectedOptions[0];
  }

  #selectedAuthTypes(): string[] {
    return this.#selectedProviderOption()?.dataset.authTypes?.split(" ").filter(Boolean) ?? [];
  }

  #selectedOAuthFlow(): "callback_url" | "device_code" | null {
    const flow = this.#selectedProviderOption()?.dataset.oauthFlow;
    if (flow === "callback_url" || flow === "device_code") return flow;
    return null;
  }

  #callbackOAuthProviderId(): CallbackOAuthStartInput["provider"] | undefined {
    if (this.#selectedOAuthFlow() !== "callback_url") return undefined;
    return this.#selectedProviderOption()?.value as CallbackOAuthStartInput["provider"];
  }

  #callbackOAuthCopy(providerId: string): {
    readonly action: string;
    readonly description: string;
    readonly status: string;
    readonly placeholder: string;
  } {
    switch (providerId) {
      case "agy":
        return {
          action: "使用 Google 账号授权 ↗",
          description: "使用 Google 账号授权 Antigravity。",
          status: "点击上方按钮完成 Google 授权后，请复制地址栏中的完整 URL 粘贴到下方。",
          placeholder: "http://127.0.0.1:34115/?code=...",
        };
      default:
        return {
          action: "Continue with ChatGPT ↗",
          description: "使用 ChatGPT Plus / Pro 订阅账号授权。",
          status: "点击上方按钮完成 ChatGPT 授权后，请复制地址栏中的完整 URL 粘贴到下方。",
          placeholder: "http://127.0.0.1:1455/auth/callback?code=...",
        };
    }
  }

  #isCreateOAuthSelected(authTypes = this.#selectedAuthTypes()): boolean {
    if (!authTypes.includes("oauth")) return false;
    if (!authTypes.includes("api_key")) return true;
    return this.#createOAuthRadio?.checked ?? false;
  }

  #deviceOAuthHintFor(providerId: string): string {
    switch (providerId) {
      case "github-copilot":
        return "使用 GitHub Copilot 订阅账号授权，点击下方按钮获取设备授权码。";
      case "kimi-coding":
        return "使用 Kimi Code 订阅账号授权，点击下方按钮获取设备授权码。";
      case "xai":
        return "使用 SuperGrok / X Premium 订阅账号授权，点击下方按钮获取设备授权码。";
      case "radius":
        return "使用 Radius 网关账号授权，授权完成后将自动同步可用模型目录。";
      default:
        return "通过设备授权码在浏览器中完成 OAuth 登录。";
    }
  }

  #syncCreateCredentialMode() {
    const option = this.#selectedProviderOption();
    const providerId = option?.value ?? "";
    const providerName = option?.label.trim() ?? "";
    if (this.#createNameInput) {
      this.#createNameInput.placeholder = providerName
        ? `留空默认 ${providerName}`
        : "留空默认使用提供商名称";
    }
    const authTypes = this.#selectedAuthTypes();
    const supportsBoth = authTypes.includes("api_key") && authTypes.includes("oauth");
    if (this.#createAuthModeField) {
      this.#createAuthModeField.hidden = !supportsBoth;
    }
    if (this.#createOAuthRadioLabel) {
      this.#createOAuthRadioLabel.textContent = option?.dataset.oauthLabel || "OAuth 授权";
    }
    if (!supportsBoth) {
      if (this.#createApiKeyRadio) {
        this.#createApiKeyRadio.checked = authTypes.includes("api_key");
      }
      if (this.#createOAuthRadio) {
        this.#createOAuthRadio.checked =
          !authTypes.includes("api_key") && authTypes.includes("oauth");
      }
    }

    const isOAuth = this.#isCreateOAuthSelected(authTypes);
    const oauthFlow = isOAuth ? this.#selectedOAuthFlow() : null;
    const isCallbackFlow = oauthFlow === "callback_url";
    const isDeviceFlow = oauthFlow === "device_code";
    const callbackProvider = isCallbackFlow ? this.#callbackOAuthProviderId() : undefined;

    if (this.#createApiKeyField) this.#createApiKeyField.hidden = isOAuth;
    if (this.#createApiKeyInput) {
      this.#createApiKeyInput.required = !isOAuth;
      if (isOAuth) this.#createApiKeyInput.value = "";
    }
    if (this.#createOAuthSection) this.#createOAuthSection.hidden = !isCallbackFlow;
    if (this.#createOAuthCallbackInput) {
      this.#createOAuthCallbackInput.required = isCallbackFlow;
    }
    if (this.#createDeviceOAuthSection) this.#createDeviceOAuthSection.hidden = !isDeviceFlow;
    if (this.#createDeviceOAuthHint && isDeviceFlow) {
      this.#createDeviceOAuthHint.textContent = this.#deviceOAuthHintFor(providerId);
    }
    if (this.#createDeviceEnterpriseField) {
      this.#createDeviceEnterpriseField.hidden = !(isDeviceFlow && providerId === "github-copilot");
    }
    if (callbackProvider !== undefined) {
      const copy = this.#callbackOAuthCopy(callbackProvider);
      if (this.#createOAuthDescription) {
        this.#createOAuthDescription.textContent = copy.description;
      }
      if (this.#createOAuthLink) this.#createOAuthLink.textContent = copy.action;
      if (this.#createOAuthCallbackInput) {
        this.#createOAuthCallbackInput.placeholder = copy.placeholder;
      }
    }

    if (!isCallbackFlow) {
      this.#createOAuthReady = false;
    }
    if (!isOAuth) {
      this.#abortOAuthFlow();
      this.#resetCreateOAuthPanel();
    } else if (isCallbackFlow) {
      this.#stopDeviceOAuthPolling();
      if (this.#createDeviceOAuthPanel) this.#createDeviceOAuthPanel.hidden = true;
      if (
        callbackProvider !== undefined &&
        this.#createCredentialDialog?.matches(":popover-open") &&
        !this.#createOAuthReady
      ) {
        void this.#startCallbackOAuthFlow(callbackProvider);
      }
    } else if (isDeviceFlow) {
      this.#abortOAuthFlow();
      this.#resetCreateOAuthPanel();
    }

    if (this.#createCredSubmit) {
      this.#createCredSubmit.disabled = false;
      this.#createCredSubmit.textContent = isCallbackFlow
        ? "完成授权并保存"
        : isDeviceFlow
          ? "获取授权码"
          : "保存凭证";
    }
    if (this.#createCredentialError) {
      this.#createCredentialError.hidden = true;
      this.#createCredentialError.textContent = "";
    }
  }

  async #startCallbackOAuthFlow(providerId: CallbackOAuthStartInput["provider"]) {
    this.#abortOAuthFlow();
    const flowController = new AbortController();
    this.#oauthAbort = flowController;
    const { signal } = flowController;
    const copy = this.#callbackOAuthCopy(providerId);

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
      const started = await apiClient.startCallbackOAuth(providerId, signal);
      if (signal.aborted) return;

      if (this.#createOAuthLink) {
        this.#createOAuthLink.href = started.authorizationUrl;
        this.#createOAuthLink.hidden = false;
      }
      if (this.#createOAuthStatus) {
        this.#createOAuthStatus.textContent = copy.status;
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
            : "生成授权链接失败，请重试。";
        this.#createCredentialError.hidden = false;
      }
    }
  }

  async #startDeviceOAuthFlow(
    provider: DeviceOAuthStartInput["provider"],
    initialName: string,
    enterpriseDomain?: string,
  ) {
    this.#abortOAuthFlow();
    const flowController = new AbortController();
    this.#oauthAbort = flowController;
    const { signal } = flowController;
    this.#deviceFlowActive = true;

    const submitBtn = this.#createCredSubmit;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "正在获取授权码…";
    }
    if (this.#createDeviceEnterpriseInput) {
      this.#createDeviceEnterpriseInput.disabled = true;
    }
    if (this.#createCredentialError) {
      this.#createCredentialError.hidden = true;
      this.#createCredentialError.textContent = "";
    }
    if (this.#createDeviceOAuthPanel) this.#createDeviceOAuthPanel.hidden = true;

    let started;
    try {
      started = await apiClient.startDeviceOAuth(
        {
          provider,
          ...(enterpriseDomain ? { enterpriseDomain } : {}),
        },
        signal,
      );
    } catch (error) {
      if (
        signal.aborted ||
        error instanceof UnauthorizedError ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return;
      }
      this.#deviceFlowActive = false;
      if (this.#createDeviceEnterpriseInput) {
        this.#createDeviceEnterpriseInput.disabled = false;
      }
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "获取授权码";
      }
      if (this.#createCredentialError) {
        this.#createCredentialError.textContent =
          error instanceof ApiError || error instanceof Error
            ? error.message
            : "获取设备授权码失败，请重试。";
        this.#createCredentialError.hidden = false;
      }
      return;
    }

    if (signal.aborted) return;

    if (this.#createDeviceOAuthCode) {
      this.#createDeviceOAuthCode.textContent = started.userCode;
    }
    if (this.#createDeviceOAuthLink) {
      this.#createDeviceOAuthLink.href = started.verificationUri;
      this.#createDeviceOAuthLink.hidden = false;
    }
    if (this.#createDeviceOAuthStatus) {
      this.#createDeviceOAuthStatus.textContent =
        "请点击上方按钮在浏览器中输入授权码完成登录，系统正在自动检测授权结果…";
    }
    if (this.#createDeviceOAuthPanel) {
      this.#createDeviceOAuthPanel.hidden = false;
    }
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "等待授权完成…";
    }

    const schedulePoll = (delaySeconds: number) => {
      if (signal.aborted) return;
      this.#devicePollTimer = window.setTimeout(
        () => {
          this.#devicePollTimer = null;
          void runPoll();
        },
        Math.max(delaySeconds, 1) * 1000,
      );
    };

    const failFlow = (message: string) => {
      this.#stopDeviceOAuthPolling();
      if (this.#createDeviceOAuthStatus) this.#createDeviceOAuthStatus.textContent = "";
      if (this.#createDeviceEnterpriseInput) {
        this.#createDeviceEnterpriseInput.disabled = false;
      }
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = "重新获取授权码";
      }
      if (this.#createCredentialError) {
        this.#createCredentialError.textContent = message;
        this.#createCredentialError.hidden = false;
      }
    };

    const runPoll = async () => {
      if (signal.aborted) return;
      const name = this.#createNameInput?.value.trim() || initialName;
      try {
        const res = await apiClient.pollDeviceOAuth({ flowId: started.flowId, name }, signal);
        if (signal.aborted) return;

        if (res.status === "pending") {
          schedulePoll(res.intervalSeconds);
          return;
        }
        if (res.status === "failed") {
          failFlow(res.error);
          return;
        }

        this.#stopDeviceOAuthPolling();
        this.#credentials = [res.credential, ...this.#credentials];
        this.#createCredentialForm?.reset();
        this.#renderCredentials();
        this.#createCredentialDialog?.hidePopover();
      } catch (error) {
        if (
          signal.aborted ||
          error instanceof UnauthorizedError ||
          (error instanceof DOMException && error.name === "AbortError")
        ) {
          return;
        }
        if (Date.now() < started.expiresAt) {
          if (this.#createDeviceOAuthStatus) {
            this.#createDeviceOAuthStatus.textContent = "网络波动，正在继续检测授权状态…";
          }
          schedulePoll(started.intervalSeconds);
        } else {
          failFlow(
            error instanceof ApiError || error instanceof Error
              ? error.message
              : "授权状态检测失败，请重试。",
          );
        }
      }
    };

    schedulePoll(started.intervalSeconds);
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
      const [me, projectsRes, credsRes, mcpRes, envHostsRes] = await Promise.all([
        apiClient.getMe(signal),
        apiClient.listProjects(signal),
        apiClient.listCredentials(signal),
        apiClient.listMcpServers(signal),
        apiClient.listEnvHosts(signal),
      ]);
      if (signal.aborted) return;

      this.#projects = projectsRes.projects;
      this.#credentials = credsRes.credentials;
      this.#mcpServers = mcpRes.servers;
      this.#envHosts = envHostsRes.hosts;

      this.#renderUserChip(me, signal);
      this.#syncCreateCredentialMode();
      this.#renderProjects();
      this.#renderCredentials();
      this.#renderMcpServers();
      this.#renderEnvHosts();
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
    for (const option of this.#providerSelect?.options ?? []) {
      if (option.value === providerId) return option.label;
    }
    return providerId;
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
    const provider = String(formData.get("provider") ?? "");
    if (!provider) return;
    const name = String(formData.get("name") ?? "").trim() || this.#providerName(provider);

    const button = this.#createCredSubmit;
    if (this.#createCredentialError) {
      this.#createCredentialError.hidden = true;
      this.#createCredentialError.textContent = "";
    }

    if (this.#isCreateOAuthSelected()) {
      const oauthFlow = this.#selectedOAuthFlow();
      if (oauthFlow === "device_code") {
        if (this.#deviceFlowActive) return;
        const enterpriseDomain = String(formData.get("enterpriseDomain") ?? "").trim();
        await this.#startDeviceOAuthFlow(
          provider as DeviceOAuthStartInput["provider"],
          name,
          enterpriseDomain || undefined,
        );
        return;
      }

      const callbackUrl = String(formData.get("callbackUrl") ?? "").trim();
      if (!callbackUrl) return;
      if (button) {
        button.disabled = true;
        button.textContent = "正在验证授权…";
      }
      try {
        const { credential } = await apiClient.completeCallbackOAuth({
          provider: provider as CallbackOAuthCompleteInput["provider"],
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
            error instanceof ApiError ? error.message : "完成授权失败，请重试。";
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
      case "open-env-host-menu": {
        const fromKeyboard = this.#pointerMenuTrigger !== button;
        this.#pointerMenuTrigger = null;
        this.#openEnvHostMenu(button, fromKeyboard);
        break;
      }
      case "open-enroll-env-host": {
        this.#openEnrollEnvDialog(null);
        break;
      }
      case "reenroll-env-host": {
        const id = button.dataset.envHostId ?? this.#menuEnvHostId ?? undefined;
        this.#envHostMenu?.hidePopover();
        const host = this.#envHosts.find((item) => item.id === id);
        if (!host) return;
        this.#openEnrollEnvDialog(host);
        break;
      }
      case "regenerate-enroll-env-cmd": {
        void this.#generateEnrollCode();
        break;
      }
      case "copy-enroll-env-cmd": {
        await copyCodeFromButton(button);
        break;
      }
      case "rename-env-host": {
        const id = button.dataset.envHostId ?? this.#menuEnvHostId ?? undefined;
        this.#envHostMenu?.hidePopover();
        const host = this.#envHosts.find((item) => item.id === id);
        if (!host || !this.#renameEnvDialog || !this.#renameEnvForm) return;
        this.#renamingEnvHostId = host.id;
        const input = this.#renameEnvForm.querySelector<HTMLInputElement>("#rename-env-name");
        if (input) input.value = host.name;
        if (this.#renameEnvError) {
          this.#renameEnvError.hidden = true;
          this.#renameEnvError.textContent = "";
        }
        this.#renameEnvDialog.showPopover();
        input?.focus();
        break;
      }
      case "delete-env-host": {
        const id = button.dataset.envHostId ?? this.#menuEnvHostId ?? undefined;
        this.#envHostMenu?.hidePopover();
        const host = this.#envHosts.find((item) => item.id === id);
        if (!host || !this.#deleteEnvDialog) return;
        this.#deletingEnvHostId = host.id;
        if (this.#deleteEnvCopy) {
          this.#deleteEnvCopy.textContent = `确认撤销并删除「${host.name}」？该机器的连接令牌将立即失效，所有项目授权也会自动移除，且操作不可撤销。`;
        }
        this.#deleteEnvDialog.showPopover();
        break;
      }
      case "confirm-delete-env-host": {
        const id = this.#deletingEnvHostId;
        if (!id) return;
        button.disabled = true;
        try {
          await apiClient.deleteEnvHost(id);
          this.#envHosts = this.#envHosts.filter((item) => item.id !== id);
          this.#renderEnvHosts();
          this.#deleteEnvDialog?.hidePopover();
        } catch (error) {
          if (error instanceof UnauthorizedError) return;
          this.#deleteEnvDialog?.hidePopover();
          if (this.#envHostsStatus) {
            this.#envHostsStatus.textContent =
              error instanceof ApiError ? error.message : "删除执行机器失败，请稍后重试。";
          }
        } finally {
          button.disabled = false;
        }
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
      case "copy-device-code": {
        const code = this.#createDeviceOAuthCode?.textContent?.trim();
        if (!code) return;
        try {
          await navigator.clipboard.writeText(code);
          const original = button.textContent ?? "复制授权码";
          button.textContent = "已复制";
          window.setTimeout(() => {
            if (button.isConnected) button.textContent = original;
          }, 1500);
        } catch {
          // Ignore clipboard permission errors.
        }
        break;
      }
      case "open-create-mcp": {
        this.#mcpEditRequestSeq++;
        this.#openMcpDialog(null);
        break;
      }
      case "edit-mcp": {
        const id = button.dataset.mcpServerId ?? this.#menuMcpServerId;
        this.#mcpMenu?.hidePopover();
        if (!id) return;

        const requestSeq = ++this.#mcpEditRequestSeq;
        const signal = this.#controller?.signal;
        try {
          const { server, headers } = await apiClient.getMcpServerForEdit(id, signal);
          if (requestSeq !== this.#mcpEditRequestSeq || signal?.aborted) return;
          this.#openMcpDialog(server, headers);
        } catch (error) {
          if (
            requestSeq !== this.#mcpEditRequestSeq ||
            signal?.aborted ||
            error instanceof UnauthorizedError
          )
            return;
          if (this.#mcpStatus) {
            this.#mcpStatus.textContent =
              error instanceof ApiError ? error.message : "加载 MCP 配置失败，请稍后重试。";
          }
        }
        break;
      }
      case "add-mcp-header-row": {
        this.#appendMcpHeaderRow()?.focus();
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
        if (server.providerAuth) {
          authBadge.textContent = `Provider · ${this.#providerName(server.providerAuth.provider)}`;
          authBadge.classList.add("neutral");
        } else if (!server.usesOAuth) {
          authBadge.textContent = "Authorization";
          authBadge.classList.add("neutral");
        } else if (server.oauthConnected) {
          authBadge.textContent = "OAuth 已授权";
          authBadge.classList.remove("neutral");
        } else if (server.authRequired) {
          authBadge.textContent = "待 OAuth 授权";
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
        } else if (server.usesOAuth && server.authRequired && !server.oauthConnected) {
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
    return keyInput;
  }

  #syncMcpAuthenticationFields() {
    const form = this.#mcpForm;
    if (!form) return;
    const mode = form.querySelector<HTMLInputElement>(
      'input[name="authentication"]:checked',
    )?.value;
    const fixed = mode === "authorization";
    const provider = mode === "provider";
    const providerField = form.querySelector<HTMLElement>("[data-mcp-provider-field]");
    const credential = form.querySelector("#mcp-provider-credential");
    if (providerField) providerField.hidden = !provider;
    if (credential instanceof HTMLSelectElement) credential.disabled = !provider;

    const keyInput = form.querySelector<HTMLInputElement>("#mcp-authorization-key");
    const authorizationField = form.querySelector<HTMLElement>("[data-mcp-authorization-field]");
    const authorizationHint = form.querySelector<HTMLElement>("[data-mcp-authorization-hint]");
    const oauthSection = form.querySelector<HTMLElement>("[data-mcp-oauth-section]");
    const oauthSettings = form.querySelector<HTMLFieldSetElement>("[data-mcp-oauth-settings]");
    const oauthHint = form.querySelector<HTMLElement>("[data-mcp-oauth-hint]");

    if (authorizationField) authorizationField.hidden = !fixed;
    if (keyInput) {
      keyInput.disabled = !fixed;
      keyInput.required = fixed && this.#mcpSavedAuth !== "authorization";
    }
    if (authorizationHint) {
      authorizationHint.textContent =
        this.#mcpSavedAuth === "authorization"
          ? "已设置 Authorization。留空保留，输入新 Key 则替换为 Bearer 认证。"
          : "只需填写 Key，系统会自动加上 Bearer 前缀。";
    }
    if (oauthSection) oauthSection.hidden = fixed || provider;
    if (oauthSettings) oauthSettings.disabled = fixed || provider;
    if (oauthHint) {
      oauthHint.textContent =
        this.#mcpSavedAuth === "authorization"
          ? "保存后将移除已设置的 Authorization，并在服务器要求时进行 OAuth 授权。"
          : this.#mcpSavedAuth === "provider"
            ? "保存后将解除凭证绑定，并在服务器要求时进行 OAuth 授权。"
            : "仅在服务器要求时进行 OAuth 授权。";
    }
  }

  #openMcpDialog(
    server: UserMcpServer | null,
    headers: Awaited<ReturnType<typeof apiClient.getMcpServerForEdit>>["headers"] = [],
  ) {
    const dialog = this.#mcpDialog;
    const form = this.#mcpForm;
    if (!dialog || !form) return;

    this.#editingMcpServerId = server?.id ?? null;
    this.#mcpSavedAuth = server?.providerAuth
      ? "provider"
      : server?.usesOAuth === false
        ? "authorization"
        : null;
    form.reset();
    this.#mcpHeadersRows?.replaceChildren();
    for (const { key, value } of headers) this.#appendMcpHeaderRow(key, value);

    if (this.#mcpSavedAuth) {
      const radio = form.querySelector<HTMLInputElement>(`#mcp-auth-${this.#mcpSavedAuth}`);
      if (radio) radio.checked = true;
    }
    const credential = form.querySelector("#mcp-provider-credential");
    if (credential instanceof HTMLSelectElement) {
      const saved = server?.providerAuth?.credentialId;
      const missing = saved && !this.#credentials.some((item) => item.id === saved);
      const placeholder = new Option(
        missing
          ? "原凭证不可用，请重新选择"
          : this.#credentials.length === 0
            ? "请先在模型凭证中添加凭证"
            : "选择模型凭证",
        "",
      );
      placeholder.disabled = true;
      placeholder.hidden = true;
      credential.replaceChildren(
        placeholder,
        ...this.#credentials.map(
          (item) => new Option(`${item.name} · ${this.#providerName(item.provider)}`, item.id),
        ),
      );
      credential.value = missing ? "" : (saved ?? "");
    }
    this.#syncMcpAuthenticationFields();

    if (this.#mcpDialogTitle) {
      this.#mcpDialogTitle.textContent = server
        ? `编辑 MCP 服务器 · ${server.name}`
        : "添加 MCP 服务器";
    }

    const nameInput = form.querySelector<HTMLInputElement>("#mcp-name");
    const urlInput = form.querySelector<HTMLInputElement>("#mcp-url");
    const descInput = form.querySelector<HTMLInputElement>("#mcp-description");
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

    if (this.#mcpOAuthAdvanced) {
      this.#mcpOAuthAdvanced.open = Boolean(
        server?.usesOAuth &&
        (server.oauth.scope ||
          server.oauth.clientId ||
          server.oauth.hasClientSecret ||
          server.oauth.clientRegistration ||
          server.oauth.authServerMetadataUrl),
      );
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
    const oauthScope = String(formData.get("oauthScope") ?? "").trim();
    const oauthClientId = String(formData.get("oauthClientId") ?? "").trim();
    const oauthClientSecret = String(formData.get("oauthClientSecret") ?? "").trim();
    const oauthClientRegistration = String(formData.get("oauthClientRegistration") ?? "").trim();
    const oauthAuthServerMetadataUrl = String(
      formData.get("oauthAuthServerMetadataUrl") ?? "",
    ).trim();

    if (!name || !url) return;

    const invalid = (message: string, field?: HTMLInputElement | null) => {
      if (this.#mcpFormError) {
        this.#mcpFormError.textContent = message;
        this.#mcpFormError.hidden = false;
      }
      field?.focus();
    };
    const headers: CreateMcpServerInput["config"]["headers"] = [];
    const headerNames = new Set<string>();
    for (const row of form.querySelectorAll<HTMLElement>("[data-mcp-header-row]")) {
      const keyInput = row.querySelector<HTMLInputElement>('input[name="headerKey"]');
      const key = keyInput?.value.trim() ?? "";
      const value = row.querySelector<HTMLInputElement>('input[name="headerValue"]')?.value ?? "";
      if (!key && !value) continue;
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)) {
        return invalid("请填写有效的请求头名称。", keyInput);
      }
      const normalized = key.toLowerCase();
      if (normalized === "authorization") {
        return invalid("请在认证方式中设置 Authorization。", keyInput);
      }
      if (headerNames.has(normalized)) return invalid("请求头名称不能重复。", keyInput);
      headerNames.add(normalized);
      headers.push({ key, value });
    }

    const mode = formData.get("authentication");
    const key = String(formData.get("authorizationKey") ?? "").trim();
    const credentialId = String(formData.get("providerCredentialId") ?? "");
    if (
      mode === "authorization" &&
      (key ? !/^[!-~]+$/.test(key) : this.#mcpSavedAuth !== "authorization")
    ) {
      return invalid(
        "请输入 Bearer Key，不要包含 Bearer 前缀或空格。",
        form.querySelector("#mcp-authorization-key"),
      );
    }

    const config: CreateMcpServerInput["config"] = {
      url,
      ...(description ? { description } : {}),
      headers,
      authentication:
        mode === "provider"
          ? { kind: "provider", credentialId }
          : mode === "authorization"
            ? { kind: "authorization", ...(key ? { key } : {}) }
            : {
                kind: "oauth",
                settings: {
                  ...(oauthClientId ? { clientId: oauthClientId } : {}),
                  ...(oauthClientSecret ? { clientSecret: oauthClientSecret } : {}),
                  ...(oauthScope ? { scope: oauthScope } : {}),
                  ...(oauthClientRegistration === "auto" ||
                  oauthClientRegistration === "dcr" ||
                  oauthClientRegistration === "cimd"
                    ? { clientRegistration: oauthClientRegistration }
                    : {}),
                  ...(oauthAuthServerMetadataUrl
                    ? { authServerMetadataUrl: oauthAuthServerMetadataUrl }
                    : {}),
                },
              },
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
        const { server } = await apiClient.updateMcpServer(editingId, { name, config });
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

  #renderEnvHosts() {
    const list = this.#envHostList;
    const template = this.#envHostTemplate;
    if (!list || !template) return;

    list.replaceChildren();
    if (this.#envHosts.length === 0) {
      if (this.#envHostsStatus) {
        this.#envHostsStatus.textContent = "暂未连接执行机器，点击右上角 + 生成配对命令。";
      }
      return;
    }
    if (this.#envHostsStatus) this.#envHostsStatus.textContent = "";

    const fragment = document.createDocumentFragment();
    for (const host of this.#envHosts) {
      const node = template.content.cloneNode(true) as DocumentFragment;
      const nameEl = node.querySelector<HTMLElement>("[data-env-host-name]");
      const statusEl = node.querySelector<HTMLElement>("[data-env-host-status]");
      const platformEl = node.querySelector<HTMLElement>("[data-env-host-platform]");
      const metaEl = node.querySelector<HTMLElement>("[data-env-host-meta]");
      const menuBtn = node.querySelector<HTMLButtonElement>('[data-action="open-env-host-menu"]');

      if (nameEl) nameEl.textContent = host.name;
      if (statusEl) {
        statusEl.textContent = host.online ? "在线" : "离线";
        statusEl.dataset.online = host.online ? "true" : "false";
      }
      if (platformEl) {
        if (host.os || host.arch) {
          platformEl.textContent = [host.os, host.arch].filter(Boolean).join(" / ");
          platformEl.hidden = false;
        } else {
          platformEl.hidden = true;
        }
      }
      if (metaEl) {
        const parts: string[] = [];
        parts.push(host.grantCount > 0 ? `已授权 ${host.grantCount} 个项目` : "尚未授权给任何项目");
        if (host.online && host.connectedAt) {
          parts.push(`本次上线 ${formatDateTime(host.connectedAt)}`);
        } else if (host.lastConnectedAt) {
          parts.push(`最近在线 ${formatDateTime(host.lastConnectedAt)}`);
        } else {
          parts.push(`配对于 ${formatDateTime(host.createdAt)}`);
        }
        metaEl.textContent = parts.join(" · ");
      }
      if (menuBtn) {
        menuBtn.dataset.envHostId = host.id;
        menuBtn.setAttribute("aria-label", `执行机器「${host.name}」操作`);
      }

      fragment.appendChild(node);
    }
    list.appendChild(fragment);
  }

  #openEnrollEnvDialog(targetHost: UserEnvHost | null) {
    const dialog = this.#enrollEnvDialog;
    if (!dialog) return;

    this.#stopEnrollPolling();
    this.#enrollingTargetHostId = targetHost?.id ?? null;
    this.#enrollBaselineIds = new Set(this.#envHosts.map((item) => item.id));

    if (this.#enrollEnvTitle) {
      this.#enrollEnvTitle.textContent = targetHost
        ? `重新配对「${targetHost.name}」`
        : "连接执行机器";
    }

    dialog.showPopover();
    void this.#generateEnrollCode();
  }

  async #generateEnrollCode() {
    const seq = ++this.#enrollRequestSeq;
    const targetHostId = this.#enrollingTargetHostId;
    this.#stopEnrollPolling();

    if (this.#enrollEnvCommand) {
      delete this.#enrollEnvCommand.dataset.highlightSig;
      delete this.#enrollEnvCommand.dataset.highlighted;
      this.#enrollEnvCommand.textContent = "正在生成配对命令…";
    }
    if (this.#enrollEnvCopyBtn) {
      this.#enrollEnvCopyBtn.disabled = true;
      delete this.#enrollEnvCopyBtn.dataset.copied;
      this.#enrollEnvCopyBtn.textContent = "复制";
    }
    if (this.#enrollEnvRegenerateBtn) this.#enrollEnvRegenerateBtn.disabled = true;
    if (this.#enrollEnvHint) this.#enrollEnvHint.textContent = "";
    if (this.#enrollEnvError) {
      this.#enrollEnvError.hidden = true;
      this.#enrollEnvError.textContent = "";
    }

    try {
      const payload = targetHostId ? { targetHostId } : {};
      const result = await apiClient.createEnvEnrollmentCode(payload);
      if (seq !== this.#enrollRequestSeq) return;

      if (this.#enrollEnvCommand) {
        highlightCodeElement(this.#enrollEnvCommand, result.command, "bash");
      }
      if (this.#enrollEnvCopyBtn) {
        this.#enrollEnvCopyBtn.disabled = false;
        this.#enrollEnvCopyBtn.focus();
      }
      if (this.#enrollEnvHint) {
        this.#enrollEnvHint.textContent = `等待机器连接…（有效期至 ${formatDateTime(result.expiresAt)}）`;
      }

      this.#startEnrollPolling(result.expiresAt);
    } catch (error) {
      if (seq !== this.#enrollRequestSeq || error instanceof UnauthorizedError) return;
      if (this.#enrollEnvCommand) this.#enrollEnvCommand.textContent = "";
      if (this.#enrollEnvError) {
        this.#enrollEnvError.textContent =
          error instanceof ApiError ? error.message : "生成配对命令失败，请重试。";
        this.#enrollEnvError.hidden = false;
      }
    } finally {
      if (seq === this.#enrollRequestSeq && this.#enrollEnvRegenerateBtn) {
        this.#enrollEnvRegenerateBtn.disabled = false;
      }
    }
  }

  #startEnrollPolling(expiresAt: number) {
    this.#stopEnrollPolling();
    const targetId = this.#enrollingTargetHostId;
    const baselineConnectedAt = targetId
      ? (this.#envHosts.find((item) => item.id === targetId)?.connectedAt ?? null)
      : null;

    this.#enrollPollTimer = window.setInterval(() => {
      if (Date.now() > expiresAt) {
        this.#stopEnrollPolling();
        if (this.#enrollEnvHint) {
          this.#enrollEnvHint.textContent = "配对码已过期，请点击「重新生成」。";
        }
        return;
      }
      void this.#pollEnvHostsAfterEnroll(targetId, baselineConnectedAt);
    }, 3000);
  }

  async #pollEnvHostsAfterEnroll(targetId: string | null, baselineConnectedAt: number | null) {
    try {
      const { hosts } = await apiClient.listEnvHosts(this.#controller?.signal);
      this.#envHosts = hosts;
      this.#renderEnvHosts();

      const matched = targetId
        ? hosts.find(
            (item) =>
              item.id === targetId && item.online && item.connectedAt !== baselineConnectedAt,
          )
        : hosts.find((item) => !this.#enrollBaselineIds.has(item.id));

      if (matched) {
        this.#stopEnrollPolling();
        if (this.#enrollEnvHint) {
          this.#enrollEnvHint.textContent = `已成功配对「${matched.name}」${matched.online ? "并上线" : ""}！`;
        }
      }
    } catch {
      // Ignore transient poll errors.
    }
  }

  async #onRenameEnvHost(event: SubmitEvent) {
    event.preventDefault();
    const id = this.#renamingEnvHostId;
    const form = this.#renameEnvForm;
    if (!id || !form) return;

    const formData = new FormData(form);
    const name = String(formData.get("name") ?? "").trim();
    if (!name) return;

    const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    if (this.#renameEnvError) {
      this.#renameEnvError.hidden = true;
      this.#renameEnvError.textContent = "";
    }

    try {
      const { host } = await apiClient.updateEnvHost(id, name);
      this.#envHosts = this.#envHosts.map((item) =>
        item.id === id ? { ...item, name: host.name, updatedAt: host.updatedAt } : item,
      );
      this.#renderEnvHosts();
      this.#renameEnvDialog?.hidePopover();
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      if (this.#renameEnvError) {
        this.#renameEnvError.textContent =
          error instanceof ApiError ? error.message : "重命名失败，请重试。";
        this.#renameEnvError.hidden = false;
      }
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }
}

if (!customElements.get("workspace-home")) {
  customElements.define("workspace-home", WorkspaceHome);
}
