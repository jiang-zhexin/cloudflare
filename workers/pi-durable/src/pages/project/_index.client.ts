import {
  apiClient,
  ApiError,
  UnauthorizedError,
  type ModelRef,
  type ProjectDetail,
  type ProviderCatalogItem,
} from "@/client/api.ts";
import { isAtBottom, syncLiveDetails } from "@/client/chat-layout.ts";
import {
  buildProjectSettingsUrl,
  buildProjectUrl,
  parseConversationIdParam,
} from "@/client/config.ts";
import { DraftStore } from "@/client/draft.ts";
import { formatBannerError, formatRunFailureBanner } from "@/client/error-format.ts";
import { formatBytes } from "@/client/format-bytes.ts";
import {
  compressPromptImage,
  createImageDataUrl,
  createPendingImageFromStored,
  loadPendingImageFromUrl,
  resolveMediaImageUrl,
  type PendingPromptImage,
} from "@/client/image-compress.ts";
import {
  copyCodeFromButton,
  copyTextFromButton,
  MarkdownStreamRenderer,
} from "@/client/markdown/index.ts";
import {
  buildEnabledModelSet,
  clampThinkingLevelForLevels,
  decodeModelKey,
  encodeModelKey,
  findCatalogModel,
  formatContextWindow,
  getAvailableProjectProviders,
  getModelThinkingLevels,
  isModelEnabledInSet,
  type ProviderModelItem,
  resolveDefaultProjectModel,
} from "@/client/models.ts";
import { Disconnected } from "@/client/session-client.ts";
import { PiSessionClient } from "@/client/session-client.ts";
import {
  COMPACTION_KEEP_RECENT_TOKENS,
  createMessageSelector,
  deriveContextUsage,
  deriveConversationUsage,
  deriveSidebarTrees,
  formatConversationLabel,
  getConversationModel,
  getConversationThinkingLevel,
  getLiveState,
  getUsageState,
  isConversationBusy,
  type ChatMessageImage,
  type ChatMessageItem,
  type CompactionView,
  type ContextUsageInfo,
  type ConversationUsageSummary,
  type InlineBranchGroup,
  type SessionSnapshotState,
  type ThinkingView,
} from "@/client/session-state.ts";
import { renderToolCalls } from "@/client/tools/render.ts";
import { renderConversationTree } from "@/client/tree-view.ts";
import {
  isShareableImageSrc,
  isShareableMediaLink,
  shareImageFromButton,
  shareMediaLink,
} from "@/client/web-share.ts";
import {
  BUILTIN_SANDBOX_ALIAS,
  BUILTIN_SANDBOX_DEFAULT_CWD,
  BUILTIN_SANDBOX_ENV_ID,
  BUILTIN_SANDBOX_HOST_NAME,
  MAX_ENV_UPLOAD_BYTES,
  MAX_PROMPT_IMAGES_TOTAL_BASE64_CHARACTERS,
  type ConversationSummary,
  type FileSearchMatchItem,
  type ProjectEnvGrantSummary,
  type ThinkingLevel,
} from "@/shared/protocol.ts";

const AUTO_LOAD_TOP_THRESHOLD_PX = 240;
const AUTO_LOAD_ERROR_COOLDOWN_MS = 3000;
const TREE_TARGET_NOT_FOUND = "无法定位目标历史消息。";
const FILE_SEARCH_DEBOUNCE_MS = 120;
const FILE_SEARCH_LIMIT = 20;

interface AtMentionToken {
  readonly start: number;
  readonly end: number;
  readonly query: string;
  readonly quoted: boolean;
}

interface ParsedBashInput {
  readonly command: string;
  readonly excludeFromContext: boolean;
}

interface ActiveEnvUpload {
  readonly id: string;
  readonly filename: string;
  readonly targetConversationId: number | null;
  readonly controller: AbortController;
  total: number;
  loaded: number;
  phase: "uploading" | "finalizing";
  rowEl?: HTMLElement;
  metaEl?: HTMLElement;
  progressEl?: HTMLProgressElement;
}

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name);
}

function findAtMentionToken(value: string, cursor: number): AtMentionToken | null {
  if (cursor <= 0 || cursor > value.length) return null;
  const before = value.slice(0, cursor);
  // Look backward for an unescaped `@` preceded by start-of-string or whitespace.
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const ch = before[i];
    if (ch === "\n" || ch === "\r") return null;
    if (ch === "@") {
      if (i > 0 && !/\s/.test(before[i - 1] ?? "")) continue;
      const afterAt = before.slice(i + 1);
      if (afterAt.startsWith('"')) {
        const inner = afterAt.slice(1);
        if (inner.includes('"')) return null;
        return { start: i, end: cursor, query: inner, quoted: true };
      }
      if (/\s/.test(afterAt)) return null;
      return { start: i, end: cursor, query: afterAt, quoted: false };
    }
  }
  return null;
}

function formatAtMentionInsert(path: string, isDir: boolean): string {
  const needsQuotes = /\s/.test(path);
  if (isDir) {
    const dirPath = path.endsWith("/") ? path : `${path}/`;
    return needsQuotes ? `@"${dirPath}` : `@${dirPath}`;
  }
  return needsQuotes ? `@"${path}" ` : `@${path} `;
}

function parseComposerBashInput(raw: string): ParsedBashInput | null {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("!!")) {
    return { excludeFromContext: true, command: trimmed.slice(2).trim() };
  }
  if (trimmed.startsWith("!")) {
    return { excludeFromContext: false, command: trimmed.slice(1).trim() };
  }
  return null;
}

function scrollIntoViewAsync(
  element: HTMLElement,
  options: ScrollIntoViewOptions,
  scroller: HTMLElement,
): Promise<void> {
  const result: unknown = element.scrollIntoView(options);
  if (result instanceof Promise) {
    return result as Promise<void>;
  }
  return new Promise<void>((resolve) => {
    let timeoutId = 0;
    const finish = () => {
      window.clearTimeout(timeoutId);
      scroller.removeEventListener("scrollend", finish);
      scroller.removeEventListener("scroll", onScroll);
      resolve();
    };
    const onScroll = () => {
      window.clearTimeout(timeoutId);
      timeoutId = window.setTimeout(finish, 100);
    };
    scroller.addEventListener("scrollend", finish, { once: true });
    scroller.addEventListener("scroll", onScroll, { passive: true });
    timeoutId = window.setTimeout(finish, 100);
  });
}

function conversationLabel(conv: ConversationSummary): string {
  return formatConversationLabel(conv);
}

function formatCompactMessageTime(epochMs: number, today: Date): string {
  const date = new Date(epochMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameYear = date.getFullYear() === today.getFullYear();
  if (sameYear && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()) {
    return time;
  }
  const monthDay = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
  return sameYear ? `${monthDay} ${time}` : `${date.getFullYear()}/${monthDay} ${time}`;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}K tokens`;
  }
  return `${tokens} tokens`;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    const digits = millions >= 10 ? 1 : 2;
    return `${millions.toFixed(digits).replace(/\.?0+$/, "")}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(tokens));
}

function formatUsageCost(amount: number, fromProvider: boolean): string {
  const prefix = fromProvider ? "" : "~";
  if (amount < 0.0001) return `${prefix}<$0.0001`;
  if (amount >= 1) return `${prefix}$${amount.toFixed(2)}`;
  if (amount >= 0.01) return `${prefix}$${amount.toFixed(3)}`;
  return `${prefix}$${amount.toFixed(4)}`;
}

function formatUsagePercent(ratio: number): string {
  if (ratio <= 0) return "0%";
  if (ratio < 0.01) return "<1%";
  return `${Math.round(ratio * 100)}%`;
}

function usageWarningLevel(ratio: number | undefined): "normal" | "warn" | "danger" {
  if (ratio === undefined) return "normal";
  if (ratio >= 0.9) return "danger";
  if (ratio >= 0.75) return "warn";
  return "normal";
}

function extractThinkingPreview(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  for (const rawLine of lines) {
    const cleaned = rawLine
      .trim()
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+>]+\s+/, "")
      .replace(/\*\*(.*?)\*\*/g, "$1")
      .replace(/__(.*?)__/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length > 0) {
      return cleaned.length > 96 ? `${cleaned.slice(0, 95)}…` : cleaned;
    }
  }
  return "";
}

class ProjectChat extends HTMLElement {
  #controller?: AbortController;
  #projectId = "";
  #initialConversationId: number | null = null;
  #projectDetail: ProjectDetail | null = null;
  #providers: readonly ProviderCatalogItem[] = [];
  #session: PiSessionClient | null = null;
  readonly #messages = createMessageSelector();
  #renderedHistory: readonly ChatMessageItem[] = [];
  #tailKeys: string[] = [];
  #revealing: number | null = null;
  #messageNodes = new Map<string, HTMLLIElement>();
  #markdownRenderers = new Map<string, MarkdownStreamRenderer>();
  #thinkingRenderers = new Map<string, MarkdownStreamRenderer>();
  #compactionRenderers = new Map<string, MarkdownStreamRenderer>();
  #viewportResizeObserver: ResizeObserver | null = null;
  #topSentinelObserver: IntersectionObserver | null = null;
  #topSentinelVisible = false;
  #autoLoadRafId: number | null = null;
  #wasLoadingOlder = false;
  #olderLoadBlockedUntil = 0;
  #olderLoadRequireScroll = false;
  #programmaticScrolling = false;
  #lastViewportHeight = 0;
  #stickToBottom = false;
  #lastConversationId: number | null = null;
  #lastConversationsRef: readonly ConversationSummary[] | null = null;
  #lastRenderedActiveId: number | null | undefined = undefined;
  #draftModel: ModelRef | undefined;
  #pendingModel: ModelRef | undefined;
  #draftThinkingLevel: ThinkingLevel | undefined;
  #draftEnvGrantId: string | undefined = undefined;
  #draftEnvCwd: string | undefined = undefined;
  #activeEnvRevoked = false;
  #activeThinkingLevels: readonly ThinkingLevel[] = ["off"];
  #renderedTicksKey = "";
  #sliderDragging = false;
  #previewThinkingLevel: ThinkingLevel | undefined;
  #pendingThinkingLevel: ThinkingLevel | undefined;
  #menuConversationId: number | null = null;
  #menuTrigger: HTMLButtonElement | null = null;
  #editingConversationId: number | null = null;
  #deletingConversationId: number | null = null;
  #deletingCascade = false;
  #treeOpen = false;
  #treeQuery = "";
  #lastTreeSignature = "";
  #lastWasBusy = false;
  #lastVisitedBranchByRoot = new Map<number, number>();
  #pendingForkEdit: { readonly conversationId: number; readonly beforeEntryId: number } | null =
    null;
  #branchGroupsByEntryId = new Map<number, InlineBranchGroup>();
  #messageTextByEntryId = new Map<number, string>();
  #messageImagesByEntryId = new Map<number, readonly ChatMessageImage[]>();
  #pendingImages: PendingPromptImage[] = [];
  #drafts!: DraftStore;
  #scope = "";
  #imageLoadController = new AbortController();
  #imageQueue: Promise<void> | null = null;
  readonly #activeUploads = new Map<string, ActiveEnvUpload>();
  #uploadSeq = 0;
  #attachMenuPointerDown = false;
  #attachMenuEnterOnOpen = false;
  #activeCatalogModel?: ProviderModelItem;
  #localRuntimeError: string | null = null;
  #dragDepth = 0;
  #scrollTargetEntryId: number | null = null;
  #scrollTargetConversationId: number | null = null;
  #scrollFlashToken = 0;
  #scrollAnchorEntryId: number | null = null;
  #scrollAnchorOffsetTop: number | null = null;
  #branchPopoverTrigger: HTMLButtonElement | null = null;
  #lastUsageKey: {
    readonly conversationId: number | null;
    readonly entries: unknown;

    readonly usageDoc: unknown;
    readonly compacting: boolean;
    readonly compactionFailure: string | undefined;
    readonly compactPending: boolean;
    readonly canCompactModel: boolean;
    readonly contextWindow: number | undefined;
  } | null = null;
  #cachedContextUsage: ContextUsageInfo | null = null;
  #cachedConversationUsage: ConversationUsageSummary | null = null;
  #cachedCanCompactModel = false;
  #compactRequestPending = false;
  #wideTreeQuery: MediaQueryList | null = null;
  readonly #coarsePointerQuery = window.matchMedia("(pointer: coarse)");
  #fileMention: AtMentionToken | null = null;
  #fileMatches: readonly FileSearchMatchItem[] = [];
  #fileActiveIndex = 0;
  #fileSearchLoading = false;
  #fileSearchToken = 0;
  #fileSearchTimer: number | null = null;

  get #pageError() {
    return document.querySelector<HTMLElement>("[data-page-error]");
  }
  get #headerProjectName() {
    return document.querySelector<HTMLElement>("[data-header-project-name]");
  }
  get #connPill() {
    return document.querySelector<HTMLElement>("[data-conn-pill]");
  }
  get #modelSelect() {
    return this.querySelector("[data-model-select]") as HTMLSelectElement | null;
  }
  get #thinkingControl() {
    return this.querySelector<HTMLElement>("[data-thinking-control]");
  }
  get #thinkingSlider() {
    return this.querySelector<HTMLInputElement>("[data-thinking-slider]");
  }
  get #thinkingTicks() {
    return this.querySelector<HTMLElement>("[data-thinking-ticks]");
  }
  get #thinkingValue() {
    return this.querySelector<HTMLButtonElement>("[data-thinking-value]");
  }
  get #settingsLink() {
    return document.querySelector<HTMLAnchorElement>("[data-settings-link]");
  }
  get #sidebarToggle() {
    return document.querySelector<HTMLButtonElement>("[data-sidebar-toggle]");
  }
  get #sidebar() {
    return this.querySelector<HTMLElement>("[data-sidebar]");
  }
  get #sidebarBackdrop() {
    return this.querySelector<HTMLElement>("[data-sidebar-backdrop]");
  }
  get #convList() {
    return this.querySelector<HTMLUListElement>("[data-conversation-list]");
  }
  get #convTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-conversation-template]");
  }
  get #setupBanner() {
    return this.querySelector<HTMLElement>("[data-setup-banner]");
  }
  get #setupBannerText() {
    return this.querySelector<HTMLElement>("[data-setup-banner-text]");
  }
  get #setupLink() {
    return this.querySelector<HTMLAnchorElement>("[data-setup-link]");
  }
  get #runtimeBanner() {
    return this.querySelector<HTMLElement>("[data-runtime-banner]");
  }
  get #runtimeBannerText() {
    return this.querySelector<HTMLElement>("[data-runtime-banner-text]");
  }
  get #viewport() {
    return this.querySelector<HTMLElement>("[data-messages-viewport]");
  }
  get #loadOlderWrap() {
    return this.querySelector<HTMLElement>("[data-load-older-wrap]");
  }
  get #loadOlderStatus() {
    return this.querySelector<HTMLElement>("[data-load-older-status]");
  }
  get #emptyState() {
    return this.querySelector<HTMLElement>("[data-empty-state]");
  }
  get #messageList() {
    return this.querySelector<HTMLOListElement>("[data-message-list]");
  }
  get #messageTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-message-template]");
  }
  get #toolCallTemplate() {
    return this.querySelector<HTMLTemplateElement>("[data-tool-call-template]");
  }

  get #composerForm() {
    return this.querySelector<HTMLFormElement>("[data-composer-form]");
  }
  get #composerBox() {
    return this.querySelector<HTMLElement>("[data-composer-box]");
  }
  get #composerAttachments() {
    return this.querySelector<HTMLElement>("[data-composer-attachments]");
  }
  get #composerUploads() {
    return this.querySelector<HTMLElement>("[data-composer-uploads]");
  }
  get #composerImageNotice() {
    return this.querySelector<HTMLElement>("[data-composer-image-notice]");
  }
  get #imageInput() {
    return this.querySelector<HTMLInputElement>("[data-image-input]");
  }
  get #fileInput() {
    return this.querySelector<HTMLInputElement>("[data-file-input]");
  }
  get #attachMenuBtn() {
    return this.querySelector<HTMLButtonElement>("[data-attach-menu-btn]");
  }
  get #attachMenu() {
    return this.querySelector<HTMLElement>("[data-attach-menu]");
  }
  get #attachMenuList() {
    return this.querySelector<HTMLElement>("[data-attach-menu-list]");
  }
  get #attachImageBtn() {
    return this.querySelector<HTMLButtonElement>("[data-attach-image-btn]");
  }
  get #attachFileBtn() {
    return this.querySelector<HTMLButtonElement>("[data-attach-file-btn]");
  }
  get #imageLightbox() {
    return this.querySelector<HTMLDialogElement>("[data-image-lightbox]");
  }
  get #imageLightboxImg() {
    return this.querySelector<HTMLImageElement>("[data-image-lightbox-img]");
  }
  get #imageLightboxShareBtn() {
    return this.querySelector<HTMLButtonElement>("[data-image-lightbox-share]");
  }
  get #chatInput() {
    return this.querySelector<HTMLTextAreaElement>("#chat-input");
  }
  get #stopBtn() {
    return this.querySelector<HTMLButtonElement>('button[data-action="abort-run"]');
  }
  get #followUpBtn() {
    return this.querySelector<HTMLButtonElement>("[data-follow-up-btn]");
  }
  get #sendBtn() {
    return this.querySelector<HTMLButtonElement>("[data-send-btn]");
  }
  get #envRevokedBar() {
    return this.querySelector<HTMLElement>("[data-env-revoked-bar]");
  }
  get #envTrigger() {
    return this.querySelector<HTMLButtonElement>("[data-env-trigger]");
  }
  get #envPopover() {
    return this.querySelector<HTMLElement>("[data-env-popover]");
  }
  get #filePopover() {
    return this.querySelector<HTMLElement>("[data-file-popover]");
  }
  get #filePopoverHint() {
    return this.querySelector<HTMLElement>("[data-file-popover-hint]");
  }
  get #filePopoverList() {
    return this.querySelector<HTMLElement>("[data-file-popover-list]");
  }
  get #filePopoverEmpty() {
    return this.querySelector<HTMLElement>("[data-file-popover-empty]");
  }
  get #usageTrigger() {
    return this.querySelector<HTMLButtonElement>("[data-usage-trigger]");
  }
  get #usageRing() {
    return this.querySelector<HTMLElement>("[data-usage-ring]");
  }
  get #usageTriggerPct() {
    return this.querySelector<HTMLElement>("[data-usage-trigger-pct]");
  }
  get #usageTriggerDetail() {
    return this.querySelector<HTMLElement>("[data-usage-trigger-detail]");
  }
  get #usagePopover() {
    return this.querySelector<HTMLElement>("[data-usage-popover]");
  }
  get #usageContextVal() {
    return this.querySelector<HTMLElement>("[data-usage-context-val]");
  }
  get #usageBar() {
    return this.querySelector<HTMLElement>("[data-usage-bar]");
  }
  get #usageBarFill() {
    return this.querySelector<HTMLElement>("[data-usage-bar-fill]");
  }
  get #usageContextNote() {
    return this.querySelector<HTMLElement>("[data-usage-context-note]");
  }
  get #usageCompactBtn() {
    return this.querySelector<HTMLButtonElement>("[data-usage-compact-btn]");
  }
  get #usageTotalsSection() {
    return this.querySelector<HTMLElement>("[data-usage-totals-section]");
  }
  get #usageTotalVal() {
    return this.querySelector<HTMLElement>("[data-usage-total-val]");
  }
  get #usageStats() {
    return this.querySelector<HTMLElement>("[data-usage-stats]");
  }
  get #usageForkNote() {
    return this.querySelector<HTMLElement>("[data-usage-fork-note]");
  }
  get #usageModelsSection() {
    return this.querySelector<HTMLElement>("[data-usage-models-section]");
  }
  get #usageModelList() {
    return this.querySelector<HTMLElement>("[data-usage-model-list]");
  }
  get #optionsEnvTitle() {
    return this.querySelector<HTMLElement>("[data-options-env-title]");
  }
  get #optionsEnvHint() {
    return this.querySelector<HTMLElement>("[data-options-env-hint]");
  }
  get #optionsEnvList() {
    return this.querySelector<HTMLElement>("[data-options-env-list]");
  }
  get #optionsEnvCwdWrap() {
    return this.querySelector<HTMLElement>("[data-options-env-cwd-wrap]");
  }
  get #optionsEnvCwdInput() {
    return this.querySelector<HTMLInputElement>("[data-options-env-cwd-input]");
  }
  get #optionsEnvReadonly() {
    return this.querySelector<HTMLElement>("[data-options-env-readonly]");
  }
  get #convMenu() {
    return this.querySelector<HTMLElement>("[data-conv-menu]");
  }
  get #renameDialog() {
    return this.querySelector<HTMLDialogElement>("[data-rename-conv-dialog]");
  }
  get #renameForm() {
    return this.querySelector<HTMLFormElement>("[data-rename-conv-form]");
  }
  get #deleteDialog() {
    return this.querySelector<HTMLDialogElement>("[data-delete-conv-dialog]");
  }
  get #deleteTitle() {
    return this.querySelector<HTMLElement>("#delete-conv-title");
  }
  get #deleteCopy() {
    return this.querySelector<HTMLElement>("#delete-conv-copy");
  }
  get #chatPage() {
    return document.querySelector<HTMLElement>("[data-chat-page]");
  }
  get #treeToggle() {
    return document.querySelector<HTMLButtonElement>("[data-tree-toggle]");
  }
  get #treeToggleCount() {
    return document.querySelector<HTMLElement>("[data-tree-toggle-count]");
  }
  get #treePanel() {
    return this.querySelector<HTMLElement>("[data-tree-panel]");
  }
  get #treeBackdrop() {
    return this.querySelector<HTMLElement>("[data-tree-backdrop]");
  }
  get #treePanelCount() {
    return this.querySelector<HTMLElement>("[data-tree-panel-count]");
  }
  get #treeSearch() {
    return this.querySelector<HTMLInputElement>("[data-tree-search]");
  }
  get #treeLoading() {
    return this.querySelector<HTMLElement>("[data-tree-loading]");
  }
  get #treeBody() {
    return this.querySelector<HTMLElement>("[data-tree-body]");
  }
  get #forkEditBar() {
    return this.querySelector<HTMLElement>("[data-fork-edit-bar]");
  }
  get #branchPopover() {
    return this.querySelector<HTMLElement>("[data-branch-popover]");
  }
  get #branchPopoverList() {
    return this.querySelector<HTMLElement>("[data-branch-popover-list]");
  }

  connectedCallback() {
    this.#controller?.abort();
    this.#session?.disconnect();
    this.#viewportResizeObserver?.disconnect();
    this.#viewportResizeObserver = null;
    this.#topSentinelObserver?.disconnect();
    this.#topSentinelObserver = null;
    if (this.#autoLoadRafId !== null) {
      window.cancelAnimationFrame(this.#autoLoadRafId);
      this.#autoLoadRafId = null;
    }
    this.#controller = new AbortController();
    const { signal } = this.#controller;

    const viewport = this.#viewport;
    if (viewport) {
      this.#lastViewportHeight = viewport.clientHeight;
      viewport.addEventListener(
        "scroll",
        () => {
          if (viewport.clientHeight === 0) return;
          if (Math.abs(viewport.clientHeight - this.#lastViewportHeight) > 1) return;
          this.#stickToBottom = isAtBottom(viewport);
          if (viewport.scrollTop > AUTO_LOAD_TOP_THRESHOLD_PX) {
            this.#olderLoadRequireScroll = false;
          } else {
            if (this.#olderLoadRequireScroll && Date.now() >= this.#olderLoadBlockedUntil) {
              this.#olderLoadRequireScroll = false;
            }
            this.#maybeAutoLoadOlder();
          }
        },
        { signal, passive: true },
      );
      if (typeof ResizeObserver !== "undefined") {
        const observer = new ResizeObserver(() => {
          const nextHeight = viewport.clientHeight;
          const prevHeight = this.#lastViewportHeight;
          this.#lastViewportHeight = nextHeight;
          if (
            nextHeight > 0 &&
            prevHeight > 0 &&
            nextHeight !== prevHeight &&
            this.#stickToBottom
          ) {
            viewport.scrollTop = viewport.scrollHeight;
          }
        });
        observer.observe(viewport);
        this.#viewportResizeObserver = observer;
      }
      const sentinel = this.#loadOlderWrap;
      if (sentinel && typeof IntersectionObserver !== "undefined") {
        const sentinelObserver = new IntersectionObserver(
          (entries) => {
            const intersecting = entries.some((entry) => entry.isIntersecting);
            this.#topSentinelVisible = intersecting;
            if (intersecting) {
              this.#maybeAutoLoadOlder();
            }
          },
          {
            root: viewport,
            rootMargin: `${AUTO_LOAD_TOP_THRESHOLD_PX}px 0px 0px 0px`,
            threshold: 0,
          },
        );
        sentinelObserver.observe(sentinel);
        this.#topSentinelObserver = sentinelObserver;
      }
    }

    const syncVisualViewport = () => this.#syncVisualViewport();
    window.visualViewport?.addEventListener("resize", syncVisualViewport, { signal });
    window.visualViewport?.addEventListener("scroll", syncVisualViewport, { signal });
    window.addEventListener("resize", syncVisualViewport, { signal });
    syncVisualViewport();

    const params = new URLSearchParams(location.search);
    const projectId = params.get("id")?.trim() ?? "";
    if (!projectId) {
      this.#showPageError("缺少项目 ID，请从工作台选择项目进入。");
      return;
    }
    this.#projectId = projectId;

    const rawConversation = params.get("conversation");
    const initialConversationId = parseConversationIdParam(rawConversation);
    this.#initialConversationId = initialConversationId;
    if (rawConversation !== null && initialConversationId === null) {
      this.#syncUrl(null, "replace");
    }
    this.#updateSettingsLinks(initialConversationId);

    window.addEventListener("popstate", () => this.#onPopState(), { signal });

    this.#sidebarToggle?.addEventListener("click", () => this.#toggleSidebar(), { signal });
    this.#sidebarBackdrop?.addEventListener("click", () => this.#setSidebarOpen(false), {
      signal,
    });
    this.#wideTreeQuery = window.matchMedia("(min-width: 72rem)");
    this.#wideTreeQuery.addEventListener("change", () => this.#syncTreePanelSemantics(), {
      signal,
    });
    this.#treeToggle?.addEventListener("click", () => this.#toggleTreePanel(), { signal });
    this.#treeBackdrop?.addEventListener("click", () => this.#setTreeOpen(false, true), {
      signal,
    });
    this.#treeSearch?.addEventListener(
      "input",
      () => {
        this.#treeQuery = this.#treeSearch?.value ?? "";
        this.#renderTreePanel();
      },
      { signal },
    );
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape" && this.#scrollTargetEntryId !== null && this.#session) {
          this.#clearScrollTarget();
          this.#syncLoadOlderIndicator(this.#session.state);
        }
        if (event.key === "Escape" && this.#treeOpen && !(this.#wideTreeQuery?.matches ?? false)) {
          event.preventDefault();
          this.#setTreeOpen(false, true);
        }
      },
      { signal },
    );
    this.#branchPopover?.addEventListener(
      "toggle",
      (event) => {
        if (
          (event as ToggleEvent).newState === "closed" &&
          !this.#branchPopover?.matches(":popover-open")
        ) {
          this.#branchPopoverTrigger = null;
        }
      },
      { signal },
    );
    this.#modelSelect?.addEventListener("change", () => this.#onModelChange(), { signal });
    this.#thinkingSlider?.addEventListener("input", () => this.#onThinkingInput(), { signal });
    this.#thinkingSlider?.addEventListener("change", () => this.#onThinkingChange(), {
      signal,
    });
    this.#thinkingSlider?.addEventListener(
      "pointerdown",
      () => {
        this.#sliderDragging = true;
      },
      { signal },
    );
    const releaseSliderDrag = () => {
      if (!this.#sliderDragging && this.#previewThinkingLevel === undefined) return;
      this.#sliderDragging = false;
      // Defer cleanup past the synchronous `change` event dispatched right after `pointerup`.
      window.setTimeout(() => {
        if (signal.aborted || this.#sliderDragging || this.#previewThinkingLevel === undefined) {
          return;
        }
        this.#previewThinkingLevel = undefined;
        this.#renderSession();
      }, 0);
    };
    window.addEventListener("pointerup", releaseSliderDrag, { signal });
    window.addEventListener("pointercancel", releaseSliderDrag, { signal });
    this.#thinkingSlider?.addEventListener("blur", releaseSliderDrag, { signal });
    this.#envPopover?.addEventListener(
      "beforetoggle",
      (event) => {
        if ((event as ToggleEvent).newState === "open") {
          this.#renderEnvPopover();
        }
      },
      { signal },
    );
    this.#usagePopover?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "open") {
          this.#renderUsagePopover();
        }
      },
      { signal },
    );
    this.#optionsEnvCwdInput?.addEventListener("change", () => this.#onEnvCwdCommit(), { signal });
    this.#syncSendMode();
    this.#coarsePointerQuery.addEventListener("change", () => this.#syncSendMode(), { signal });
    this.#composerForm?.addEventListener("submit", (event) => this.#onSubmit(event), { signal });
    this.#imageInput?.addEventListener(
      "change",
      () => {
        const input = this.#imageInput;
        if (!input?.files || input.files.length === 0) return;
        const files = [...input.files];
        input.value = "";
        this.#queueImages(files.filter(isImageFile));
      },
      { signal },
    );
    this.#fileInput?.addEventListener(
      "change",
      () => {
        const input = this.#fileInput;
        if (!input?.files || input.files.length === 0) return;
        const files = [...input.files];
        input.value = "";
        void this.#uploadEnvFiles(files);
      },
      { signal },
    );
    this.#setupAttachMenu(signal);
    this.#chatInput?.addEventListener("paste", (event) => this.#onPaste(event), { signal });
    const composerBox = this.#composerBox;
    if (composerBox) {
      composerBox.addEventListener("dragenter", (event) => this.#onComposerDragEnter(event), {
        signal,
      });
      composerBox.addEventListener("dragover", (event) => this.#onComposerDragOver(event), {
        signal,
      });
      composerBox.addEventListener("dragleave", (event) => this.#onComposerDragLeave(event), {
        signal,
      });
      composerBox.addEventListener("drop", (event) => this.#onComposerDrop(event), { signal });
    }
    const lightbox = this.#imageLightbox;
    if (lightbox) {
      lightbox.addEventListener(
        "close",
        () => {
          lightbox.returnValue = "";
          this.#imageLightboxImg?.removeAttribute("src");
          const shareBtn = this.#imageLightboxShareBtn;
          if (shareBtn) {
            shareBtn.hidden = true;
            delete shareBtn.dataset.sharing;
            shareBtn.removeAttribute("aria-busy");
            delete shareBtn.dataset.shareUrl;
            delete shareBtn.dataset.shareAlt;
          }
        },
        { signal },
      );
      // Light-dismiss fallback for browsers without native <dialog closedby="any"> support (e.g. Safari).
      if (!("closedBy" in HTMLDialogElement.prototype)) {
        const isOutside = (e: PointerEvent): boolean => {
          const rect = lightbox.getBoundingClientRect();
          return (
            e.clientX < rect.left ||
            e.clientX > rect.right ||
            e.clientY < rect.top ||
            e.clientY > rect.bottom
          );
        };
        let pressedOutside = false;
        lightbox.addEventListener(
          "pointerdown",
          (e) => {
            pressedOutside = isOutside(e);
          },
          { signal },
        );
        lightbox.addEventListener(
          "pointerup",
          (e) => {
            if (pressedOutside && isOutside(e)) lightbox.close();
            pressedOutside = false;
          },
          { signal },
        );
      }
    }
    this.#renameForm?.addEventListener("submit", (event) => this.#onRenameSubmit(event), {
      signal,
    });
    this.#convMenu?.addEventListener(
      "toggle",
      (event) => {
        const menu = this.#convMenu;
        const open = (event as ToggleEvent).newState === "open";
        this.#menuTrigger?.setAttribute("aria-expanded", String(open));
        if (!open && !menu?.matches(":popover-open")) {
          this.#menuTrigger = null;
          this.#menuConversationId = null;
        }
      },
      { signal },
    );
    this.#renameDialog?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed") {
          this.#editingConversationId = null;
        }
      },
      { signal },
    );
    this.#deleteDialog?.addEventListener(
      "toggle",
      (event) => {
        if ((event as ToggleEvent).newState === "closed") {
          this.#deletingConversationId = null;
          this.#deletingCascade = false;
        }
      },
      { signal },
    );
    this.#chatInput?.addEventListener("keydown", (event) => this.#onTextareaKeydown(event), {
      signal,
    });
    this.#chatInput?.addEventListener(
      "input",
      () => {
        this.#saveDraft();
        this.#syncBashMode();
        this.#updateFileAutocomplete();
      },
      { signal },
    );
    this.#chatInput?.addEventListener("click", () => this.#updateFileAutocomplete(), { signal });
    this.#chatInput?.addEventListener(
      "keyup",
      (event) => {
        if (
          event.key === "ArrowLeft" ||
          event.key === "ArrowRight" ||
          event.key === "Home" ||
          event.key === "End"
        ) {
          this.#updateFileAutocomplete();
        }
      },
      { signal },
    );
    this.#chatInput?.addEventListener("blur", () => this.#closeFileAutocomplete(), { signal });
    this.#filePopover?.addEventListener(
      "mousedown",
      (event) => {
        // Keep focus inside textarea when clicking an autocomplete option.
        event.preventDefault();
      },
      { signal },
    );
    this.#filePopover?.addEventListener(
      "click",
      (event) => {
        const btn = (event.target as Element | null)?.closest<HTMLButtonElement>(
          "button[data-file-option-index]",
        );
        if (!btn) return;
        const idx = Number(btn.dataset.fileOptionIndex);
        const match = this.#fileMatches[idx];
        if (match !== undefined) {
          this.#acceptFileMatch(match);
        }
      },
      { signal },
    );
    this.addEventListener("click", (event) => this.#onClick(event), { signal });

    void this.#init(signal);
  }

  disconnectedCallback() {
    this.#controller?.abort();
    for (const upload of this.#activeUploads.values()) {
      upload.controller.abort();
    }
    this.#activeUploads.clear();
    this.#closeFileAutocomplete();
    this.#session?.disconnect();
    this.#session = null;
    this.#viewportResizeObserver?.disconnect();
    this.#viewportResizeObserver = null;
    this.#topSentinelObserver?.disconnect();
    this.#topSentinelObserver = null;
    if (this.#autoLoadRafId !== null) {
      window.cancelAnimationFrame(this.#autoLoadRafId);
      this.#autoLoadRafId = null;
    }
    this.#clearScrollTarget();
    this.#scrollFlashToken++;
    this.#programmaticScrolling = false;
    const page = this.closest<HTMLElement>(".chat-page");
    page?.style.removeProperty("--vv-height");
    page?.style.removeProperty("--vv-offset-top");
    for (const renderer of this.#markdownRenderers.values()) {
      renderer.destroy();
    }
    this.#markdownRenderers.clear();
    for (const renderer of this.#thinkingRenderers.values()) {
      renderer.destroy();
    }
    this.#thinkingRenderers.clear();
    for (const renderer of this.#compactionRenderers.values()) {
      renderer.destroy();
    }
    this.#compactionRenderers.clear();
    this.#clearPendingImages();
  }

  #syncVisualViewport() {
    const vv = window.visualViewport;
    const page = this.closest<HTMLElement>(".chat-page");
    if (!vv || !page) return;

    if (Math.abs(vv.scale - 1) > 0.05) {
      page.style.removeProperty("--vv-height");
      page.style.removeProperty("--vv-offset-top");
      return;
    }

    const heightDiff = window.innerHeight - vv.height;
    const offsetTop = Math.max(0, vv.offsetTop);

    // When `interactive-widget=resizes-content` resizes the layout viewport natively,
    // `innerHeight` matches `visualViewport.height` and `offsetTop` stays 0.
    if (heightDiff <= 2 && offsetTop <= 1) {
      page.style.removeProperty("--vv-height");
      page.style.removeProperty("--vv-offset-top");
      return;
    }

    page.style.setProperty("--vv-height", `${vv.height}px`);
    page.style.setProperty("--vv-offset-top", `${offsetTop}px`);
  }

  #showPageError(message: string) {
    const el = this.#pageError;
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
    this.hidden = true;
  }

  #toggleSidebar() {
    const isOpen = this.#sidebar?.classList.contains("open") ?? false;
    this.#setSidebarOpen(!isOpen);
  }

  #setSidebarOpen(open: boolean) {
    this.#sidebar?.classList.toggle("open", open);
    if (this.#sidebarBackdrop) this.#sidebarBackdrop.hidden = !open;
    this.#sidebarToggle?.setAttribute("aria-expanded", String(open));
  }

  #toggleTreePanel() {
    this.#setTreeOpen(!this.#treeOpen, false);
  }

  #setTreeOpen(open: boolean, restoreFocus = false) {
    if (open && this.#session?.state.activeConversationId == null) return;
    this.#treeOpen = open;
    this.classList.toggle("tree-open", open);
    this.#chatPage?.classList.toggle("tree-open", open);
    const panel = this.#treePanel;
    if (panel) panel.hidden = !open;
    this.#treeToggle?.setAttribute("aria-expanded", String(open));
    this.#syncTreePanelSemantics();

    if (open) {
      this.#setSidebarOpen(false);
      this.#requestActiveTree(true);
      this.#renderTreePanel();
      if (!(this.#wideTreeQuery?.matches ?? false)) {
        this.#treePanel
          ?.querySelector<HTMLButtonElement>('[data-action="close-tree-panel"]')
          ?.focus();
      }
    } else {
      this.#lastTreeSignature = "";
      if (restoreFocus) {
        this.#treeToggle?.focus();
      }
    }
  }

  #syncTreePanelSemantics() {
    const panel = this.#treePanel;
    const backdrop = this.#treeBackdrop;
    const isWide = this.#wideTreeQuery?.matches ?? false;
    const isOverlay = this.#treeOpen && !isWide;
    if (backdrop) backdrop.hidden = !isOverlay;
    if (panel) {
      if (isOverlay) {
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-modal", "true");
      } else {
        panel.removeAttribute("role");
        panel.removeAttribute("aria-modal");
      }
    }
  }

  #requestActiveTree(force = false) {
    if (!this.#treeOpen || !this.#session) return;
    const activeId = this.#session.state.activeConversationId;
    if (activeId === null) return;
    const activeSummary = this.#session.state.conversations.find((c) => c.id === activeId);
    const rootId = activeSummary?.rootId ?? activeId;
    const treeIds = this.#session.state.conversations
      .filter((c) => c.rootId === rootId)
      .map((c) => `${c.id}:${c.title ?? ""}`)
      .join(",");
    const signature = `${rootId}|${activeId}|${treeIds}`;
    if (!force && signature === this.#lastTreeSignature) {
      return;
    }
    this.#lastTreeSignature = signature;
    this.#session.requestTree(activeId);
  }

  #setPendingForkEdit(
    next: { readonly conversationId: number; readonly beforeEntryId: number } | null,
  ) {
    this.#pendingForkEdit = next;
    this.#selectDraft();
    this.#syncBashMode();
    if (this.#forkEditBar) {
      this.#forkEditBar.hidden = next === null;
    }
  }

  #saveDraft() {
    if (this.#scope)
      this.#drafts.set(this.#scope, {
        text: this.#chatInput?.value ?? "",
        images: this.#pendingImages,
      });
  }

  #selectDraft() {
    if (!this.#session) return;
    const { activeConversationId, pendingConversationId } = this.#session.state;
    const id = pendingConversationId ?? activeConversationId;
    const fork = this.#pendingForkEdit;
    if (fork && fork.conversationId !== id) {
      this.#setPendingForkEdit(null);
      return;
    }
    const scope = fork ? `fork:${id}:${fork.beforeEntryId}` : String(id ?? "new");
    if (scope === this.#scope) return;
    this.#saveDraft();
    this.#scope = scope;
    this.#restoreDraft();
  }

  #restoreDraft() {
    this.#clearPendingImages();
    const draft = this.#drafts.get(this.#scope);
    if (this.#chatInput) this.#chatInput.value = draft.text;
    this.#pendingImages = draft.images;
    this.#renderComposerAttachments();
    this.#closeFileAutocomplete();
    this.#syncBashMode();
  }

  #syncUrl(conversationId: number | null, mode: "push" | "replace") {
    const url = new URL(location.href);
    url.searchParams.set("id", this.#projectId);
    if (conversationId === null) {
      url.searchParams.delete("conversation");
    } else {
      url.searchParams.set("conversation", String(conversationId));
    }
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    const currentUrl = `${location.pathname}${location.search}${location.hash}`;
    if (nextUrl === currentUrl) return;
    if (mode === "push") {
      history.pushState(null, "", nextUrl);
    } else {
      history.replaceState(null, "", nextUrl);
    }
  }

  #updateSettingsLinks(
    conversationId: number | null,
    setupHash: "#credentials" | "#models" = "#credentials",
  ) {
    if (this.#settingsLink) {
      this.#settingsLink.href = buildProjectSettingsUrl(this.#projectId, conversationId);
    }
    if (this.#setupLink) {
      this.#setupLink.href = buildProjectSettingsUrl(this.#projectId, conversationId, setupHash);
    }
  }

  #updateDocumentTitle(
    conversations: readonly ConversationSummary[],
    conversationId: number | null,
  ) {
    const projectName = this.#projectDetail?.project.name;
    if (!projectName) return;
    const activeConv =
      conversationId === null
        ? undefined
        : conversations.find((item) => item.id === conversationId);
    const nextTitle = activeConv
      ? `${conversationLabel(activeConv)} · ${projectName} · Zhexin Cloud`
      : `${projectName} · Zhexin Cloud`;
    if (document.title !== nextTitle) {
      document.title = nextTitle;
    }
  }

  #openConversation(conversationId: number) {
    if (!this.#session) return;
    this.#setPendingForkEdit(null);
    if (this.#scrollTargetConversationId !== conversationId) {
      this.#clearScrollTarget();
      this.#scrollFlashToken++;
    }
    const currentTarget =
      this.#session.state.pendingConversationId ?? this.#session.state.activeConversationId;
    if (currentTarget === conversationId) return;
    if (this.#session.state.connection !== "closed") {
      this.#syncUrl(conversationId, "push");
    }
    this.#session.openConversation(conversationId);
  }

  #startDraft() {
    if (!this.#session) return;
    this.#setPendingForkEdit(null);
    this.#clearScrollTarget();
    this.#scrollFlashToken++;
    if (this.#treeOpen) this.#setTreeOpen(false);
    this.#draftModel = undefined;
    this.#pendingModel = undefined;
    this.#draftThinkingLevel = undefined;
    this.#draftEnvGrantId = undefined;
    this.#draftEnvCwd = undefined;
    this.#pendingThinkingLevel = undefined;
    this.#previewThinkingLevel = undefined;
    this.#sliderDragging = false;
    this.#syncUrl(null, "push");
    this.#session.startDraft();
  }

  #onPopState() {
    const params = new URLSearchParams(location.search);
    const nextProjectId = params.get("id")?.trim() ?? "";
    if (nextProjectId !== this.#projectId) {
      location.reload();
      return;
    }

    const rawConversation = params.get("conversation");
    const nextConversationId = parseConversationIdParam(rawConversation);
    if (rawConversation !== null && nextConversationId === null) {
      this.#syncUrl(null, "replace");
    }

    if (!this.#session) {
      this.#initialConversationId = nextConversationId;
      this.#updateSettingsLinks(nextConversationId);
      return;
    }

    const currentTarget =
      this.#session.state.pendingConversationId ?? this.#session.state.activeConversationId;
    if (nextConversationId === currentTarget) return;

    if (nextConversationId === null) {
      this.#draftModel = undefined;
      this.#pendingModel = undefined;
      this.#draftThinkingLevel = undefined;
      this.#draftEnvGrantId = undefined;
      this.#draftEnvCwd = undefined;
      this.#pendingThinkingLevel = undefined;
      this.#previewThinkingLevel = undefined;
      this.#sliderDragging = false;
      this.#session.startDraft();
    } else {
      this.#session.openConversation(nextConversationId);
    }
  }

  async #init(signal: AbortSignal) {
    try {
      const [detail, providersRes] = await Promise.all([
        apiClient.getProject(this.#projectId, signal),
        apiClient.listProjectProviders(this.#projectId, { signal }),
      ]);
      if (signal.aborted) return;

      this.#drafts = new DraftStore(detail.viewerId, this.#projectId);
      this.#projectDetail = detail;
      this.#providers = providersRes.providers;

      document.title = `${detail.project.name} · Zhexin Cloud`;
      if (this.#headerProjectName) {
        this.#headerProjectName.textContent = detail.project.name;
        this.#headerProjectName.title = detail.project.name;
      }

      this.#populateModelSelect();
      this.hidden = false;

      const session = new PiSessionClient(this.#projectId, this.#initialConversationId);
      this.#session = session;
      session.onReturn = (id, { text, images }) => {
        const scope = String(id);
        this.#saveDraft();
        this.#drafts.prepend(scope, { text, images: images.map(createPendingImageFromStored) });
        if (scope === this.#scope) this.#restoreDraft();
      };
      session.addEventListener("change", () => this.#renderSession(), { signal });
      session.addEventListener(
        "stream",
        () => {
          const { history, tail } = this.#messages(session.state);
          this.#renderMessages(
            history,
            tail,
            false,
            session.state.pendingConversationId !== null,
            session.state,
          );
        },
        { signal },
      );
      session.connect();
      this.#renderSession();
    } catch (error) {
      if (signal.aborted || error instanceof UnauthorizedError) return;
      this.#showPageError(
        error instanceof ApiError ? error.message : "无法加载项目，请返回工作台重试。",
      );
    }
  }

  #populateModelSelect() {
    const select = this.#modelSelect;
    if (!select) return;

    const boundProviders = new Set(
      (this.#projectDetail?.credentials ?? []).map((item) => item.provider),
    );
    const availableProviders = getAvailableProjectProviders(this.#providers, this.#projectDetail);

    if (availableProviders.length === 0) {
      const empty = document.createElement("option");
      empty.value = "";
      empty.textContent = boundProviders.size === 0 ? "暂无可用模型" : "未启用任何模型";
      select.replaceChildren(empty);
      return;
    }

    const groups: HTMLOptGroupElement[] = [];
    for (const { provider, models } of availableProviders) {
      const group = document.createElement("optgroup");
      group.label = provider.name;
      for (const model of models) {
        const opt = document.createElement("option");
        opt.value = encodeModelKey(provider.id, model.id);
        opt.textContent = model.name;
        group.appendChild(opt);
      }
      groups.push(group);
    }

    select.replaceChildren(...groups);
  }

  #resolveFallbackModel(): ModelRef | undefined {
    return resolveDefaultProjectModel(this.#providers, this.#projectDetail)?.model;
  }

  #syncModelSelectSelection(
    activeModel: { readonly provider: string; readonly modelId: string } | undefined,
    isDisabledByScope: boolean,
    disabled: boolean,
  ) {
    const select = this.#modelSelect;
    if (!select) return;

    const staleOpt = select.querySelector<HTMLOptionElement>("[data-inactive-model-option]");
    const encoded = activeModel ? encodeModelKey(activeModel.provider, activeModel.modelId) : "";
    const hasRegularOption =
      encoded.length > 0 &&
      Array.from(select.options).some(
        (opt) => opt !== staleOpt && opt.value === encoded && opt.value.length > 0,
      );

    if (hasRegularOption) {
      staleOpt?.remove();
      select.value = encoded;
    } else if (activeModel !== undefined && isDisabledByScope) {
      const catalogEntry = findCatalogModel(
        this.#providers,
        activeModel.provider,
        activeModel.modelId,
      );
      const label = `${catalogEntry?.model.name ?? activeModel.modelId}（已禁用）`;
      const opt = staleOpt ?? document.createElement("option");
      opt.dataset.inactiveModelOption = "true";
      opt.value = encoded;
      opt.textContent = label;
      opt.disabled = true;
      if (!opt.isConnected) {
        select.insertBefore(opt, select.firstChild);
      }
      select.value = encoded;
    } else {
      staleOpt?.remove();
      select.value = "";
    }

    select.disabled = disabled;
    const name = select.selectedOptions[0]?.label ?? activeModel?.modelId ?? "选择模型";
    const label = this.querySelector("[data-composer-model]");
    if (label && label.textContent !== name) label.textContent = name;
    select.title = name;
  }

  #setRuntimeBanner(message: string | null) {
    const banner = this.#runtimeBanner;
    if (!banner) return;
    const textEl = this.#runtimeBannerText;
    if (textEl) {
      textEl.textContent = message ?? "";
      textEl.title = message ?? "";
    } else {
      banner.textContent = message ?? "";
    }
    banner.hidden = message === null;
  }

  #renderSession() {
    const session = this.#session;
    if (!session) return;
    const state = session.state;
    this.#selectDraft();

    if (this.#connPill) {
      const labels = {
        connecting: "连接中",
        connected: "已连接",
        reconnecting: "重连中",
        closed: "已断开",
      } as const;
      this.#connPill.textContent = labels[state.connection];
      this.#connPill.dataset.state = state.connection;
    }

    const effectiveConversationId = state.pendingConversationId ?? state.activeConversationId;
    const isLoadingConversation =
      state.pendingConversationId !== null &&
      state.activeConversationId !== state.pendingConversationId;

    const boundProviders = new Set(
      (this.#projectDetail?.credentials ?? []).map((item) => item.provider),
    );
    const enabledSet = buildEnabledModelSet(this.#projectDetail?.settings.enabledModels);
    const availableProviders = getAvailableProjectProviders(this.#providers, this.#projectDetail);

    const switched = this.#lastConversationId !== state.activeConversationId;
    if (switched) {
      this.#pendingModel = undefined;
      this.#pendingThinkingLevel = undefined;
      this.#previewThinkingLevel = undefined;
      this.#sliderDragging = false;
      this.#localRuntimeError = null;
      this.#wasLoadingOlder = false;
      this.#olderLoadBlockedUntil = 0;
      this.#olderLoadRequireScroll = false;
      this.#topSentinelVisible = false;
      if (state.activeConversationId !== null) {
        this.#draftThinkingLevel = undefined;
      }
      if (
        this.#scrollTargetConversationId !== null &&
        state.activeConversationId !== null &&
        this.#scrollTargetConversationId !== state.activeConversationId
      ) {
        this.#clearScrollTarget();
      }
    }

    const fallbackModel = this.#resolveFallbackModel();
    const serverModel = getConversationModel(state.view);
    if (
      effectiveConversationId !== null &&
      this.#pendingModel !== undefined &&
      ((serverModel !== undefined &&
        serverModel.provider === this.#pendingModel.provider &&
        serverModel.modelId === this.#pendingModel.modelId) ||
        state.error !== null)
    ) {
      this.#pendingModel = undefined;
    }
    const activeModel =
      effectiveConversationId === null
        ? (this.#draftModel ?? fallbackModel)
        : (this.#pendingModel ?? serverModel ?? fallbackModel);

    const needsKey = boundProviders.size === 0;
    const noEnabledModels = !needsKey && availableProviders.length === 0;
    const missingKeyForActiveModel =
      activeModel !== undefined && !boundProviders.has(activeModel.provider);
    const activeModelDisabled =
      activeModel !== undefined &&
      boundProviders.has(activeModel.provider) &&
      !isModelEnabledInSet(enabledSet, activeModel.provider, activeModel.modelId);
    const needsModel = activeModel === undefined;

    const setupHash: "#credentials" | "#models" =
      needsKey || missingKeyForActiveModel ? "#credentials" : "#models";

    this.#activeCatalogModel = activeModel
      ? findCatalogModel(this.#providers, activeModel.provider, activeModel.modelId)?.model
      : undefined;

    const supportedThinkingLevels = getModelThinkingLevels(this.#providers, activeModel);
    this.#activeThinkingLevels = supportedThinkingLevels;
    const serverThinkingLevel = getConversationThinkingLevel(state.view);
    if (
      effectiveConversationId !== null &&
      this.#pendingThinkingLevel !== undefined &&
      (serverThinkingLevel === this.#pendingThinkingLevel || state.error !== null)
    ) {
      this.#pendingThinkingLevel = undefined;
    }
    const baseThinkingLevel: ThinkingLevel =
      effectiveConversationId === null
        ? (this.#draftThinkingLevel ?? this.#resolveDefaultThinkingLevel(state))
        : (this.#pendingThinkingLevel ?? serverThinkingLevel);
    const clampedThinkingLevel = clampThinkingLevelForLevels(
      supportedThinkingLevels,
      this.#previewThinkingLevel ?? baseThinkingLevel,
    );

    if (effectiveConversationId !== null) {
      const activeSummary = state.conversations.find((c) => c.id === effectiveConversationId);
      if (activeSummary !== undefined) {
        this.#lastVisitedBranchByRoot.set(activeSummary.rootId, activeSummary.id);
      }
    } else if (this.#treeOpen) {
      this.#setTreeOpen(false);
    }

    if (this.#treeToggle) {
      this.#treeToggle.hidden = effectiveConversationId === null;
      if (effectiveConversationId !== null && this.#treeToggleCount) {
        const activeSummary = state.conversations.find((c) => c.id === effectiveConversationId);
        const branchCount =
          activeSummary === undefined
            ? 1
            : state.conversations.filter((c) => c.rootId === activeSummary.rootId).length;
        this.#treeToggleCount.hidden = branchCount <= 1;
        this.#treeToggleCount.textContent = branchCount > 1 ? String(branchCount) : "";
      }
    }

    this.#syncUrl(effectiveConversationId, "replace");
    this.#updateSettingsLinks(effectiveConversationId, setupHash);
    this.#updateDocumentTitle(state.conversations, effectiveConversationId);
    this.#renderConversations(state.conversations, effectiveConversationId);
    this.#syncModelSelectSelection(
      activeModel,
      activeModelDisabled,
      isLoadingConversation || availableProviders.length === 0,
    );
    const thinkingDisabled = isLoadingConversation || needsModel || activeModelDisabled;
    this.#syncThinkingSlider(supportedThinkingLevels, clampedThinkingLevel, thinkingDisabled);
    this.#syncEnvControl(state, effectiveConversationId, isLoadingConversation);
    const canCompactModel =
      !needsKey &&
      !needsModel &&
      !missingKeyForActiveModel &&
      !activeModelDisabled &&
      state.connection === "connected";
    if (switched || state.error !== null) {
      this.#compactRequestPending = false;
    }
    this.#syncUsageControl(
      state,
      effectiveConversationId,
      isLoadingConversation,
      activeModel,
      canCompactModel,
    );

    if (this.#setupBanner && this.#setupBannerText) {
      const isOwner = this.#projectDetail?.project.role === "owner";
      let message = "";
      if (needsKey) {
        message = isOwner ? "尚未授权模型凭证。" : "尚未授权模型凭证，请联系项目所有者。";
      } else if (noEnabledModels) {
        message = isOwner ? "尚未启用语言模型。" : "尚未启用语言模型，请联系项目所有者。";
      } else if (missingKeyForActiveModel) {
        message = isOwner
          ? `尚未授权${activeModel.provider}的模型凭证。`
          : `尚未授权${activeModel.provider}的模型凭证，请切换模型或联系项目所有者。`;
      } else if (activeModelDisabled) {
        const catalogEntry = findCatalogModel(
          this.#providers,
          activeModel.provider,
          activeModel.modelId,
        );
        const modelLabel = catalogEntry?.model.name ?? activeModel.modelId;
        message = isOwner
          ? `${modelLabel}已禁用，请切换模型或重新启用。`
          : `${modelLabel}已禁用，请切换模型。`;
      } else if (needsModel) {
        message = isOwner ? "请选择模型或设置默认模型。" : "请选择模型。";
      }
      if (this.#setupBannerText.textContent !== message)
        this.#setupBannerText.textContent = message;
      this.#setupBanner.hidden = !message;
      if (this.#setupLink) this.#setupLink.hidden = !isOwner;
    }

    this.#lastConversationId = state.activeConversationId;
    const { history, tail } = this.#messages(state);

    const live = getLiveState(state.view);
    const failure = live?.runFailure;
    const lastItem = tail.at(-1) ?? history.at(-1);
    const failureShownInMessages =
      failure?.reason === "model_error" &&
      lastItem?.role === "assistant" &&
      Boolean(lastItem.isError);

    const runtimeError = this.#localRuntimeError
      ? formatBannerError(this.#localRuntimeError)
      : state.error
        ? formatBannerError(state.error)
        : failure &&
            failure.reason !== "aborted" &&
            failure.reason !== "nothing_to_answer" &&
            !failureShownInMessages
          ? formatRunFailureBanner(failure.reason, failure.detail)
          : null;
    this.#setRuntimeBanner(runtimeError);

    const busy = isConversationBusy(state.view);
    const bashRunning = state.activeBash !== null;
    if (this.#stopBtn) this.#stopBtn.hidden = !(busy || bashRunning);
    if (switched) {
      this.#closeFileAutocomplete();
    }
    this.#syncBashMode(isLoadingConversation);

    const olderLoadJustFailed =
      !switched && this.#wasLoadingOlder && !state.loadingOlder && state.error !== null;
    if (olderLoadJustFailed) {
      this.#olderLoadBlockedUntil = Date.now() + AUTO_LOAD_ERROR_COOLDOWN_MS;
      this.#olderLoadRequireScroll = true;
      this.#clearScrollTarget();
    } else if (!switched && this.#wasLoadingOlder && !state.loadingOlder && state.error === null) {
      this.#olderLoadBlockedUntil = 0;
      this.#olderLoadRequireScroll = false;
    }
    this.#wasLoadingOlder = state.loadingOlder;

    this.#renderMessages(history, tail, switched, isLoadingConversation, state);

    const runJustEnded = this.#lastWasBusy && !busy;
    if (this.#lastWasBusy !== busy) {
      this.#lastWasBusy = busy;
      this.#syncSendMode();
    }
    if (this.#treeOpen && state.activeConversationId !== null) {
      this.#requestActiveTree(runJustEnded);
      this.#renderTreePanel();
    }
  }

  #renderTreePanel() {
    if (!this.#treeOpen || !this.#session) return;
    const body = this.#treeBody;
    const loadingEl = this.#treeLoading;
    const countEl = this.#treePanelCount;
    if (!body) return;

    const { tree, treeLoading, activeConversationId } = this.#session.state;
    if (loadingEl) {
      loadingEl.hidden = !(treeLoading && tree === null);
    }

    if (countEl) {
      const count = tree?.branches.length ?? 0;
      countEl.hidden = count === 0;
      countEl.textContent = count > 0 ? `${count} 分支` : "";
    }

    if (tree === null) {
      if (!treeLoading) {
        body.replaceChildren();
      }
      return;
    }

    renderConversationTree(body, {
      tree,
      activeConversationId,
      query: this.#treeQuery,
    });
  }

  #renderConversations(conversations: readonly ConversationSummary[], activeId: number | null) {
    if (this.#lastConversationsRef === conversations && this.#lastRenderedActiveId === activeId) {
      return;
    }
    this.#lastConversationsRef = conversations;
    this.#lastRenderedActiveId = activeId;

    const list = this.#convList;
    const template = this.#convTemplate;
    if (!list || !template) return;

    const trees = deriveSidebarTrees(conversations, activeId);
    const nodes = trees.map((treeItem) => {
      const conv = treeItem.root;
      const fragment = template.content.cloneNode(true) as DocumentFragment;
      const row = fragment.querySelector<HTMLLIElement>(".conv-row");
      const openLink = fragment.querySelector<HTMLAnchorElement>(
        'a[data-action="open-conversation"]',
      );
      const moreBtn = fragment.querySelector<HTMLButtonElement>(
        'button[data-action="open-conv-menu"]',
      );
      const label = fragment.querySelector<HTMLElement>("[data-conv-label]");
      const branchBadge = fragment.querySelector<HTMLElement>("[data-conv-branch-badge]");
      const branchCountEl = fragment.querySelector<HTMLElement>("[data-conv-branch-count]");

      const text = conversationLabel(conv);
      if (label) {
        label.textContent = text;
      }
      if (branchBadge && branchCountEl) {
        const showBranches = treeItem.branchCount > 1;
        branchBadge.hidden = !showBranches;
        if (showBranches) {
          branchCountEl.textContent = String(treeItem.branchCount);
          branchBadge.title = `包含 ${treeItem.branchCount} 条分支`;
        }
      }
      if (row && treeItem.isActive) {
        row.classList.add("active");
      }
      const preferredTarget = this.#lastVisitedBranchByRoot.get(conv.id) ?? treeItem.latestBranchId;
      const targetId = conversations.some((c) => c.id === preferredTarget)
        ? preferredTarget
        : treeItem.latestBranchId;

      if (openLink) {
        openLink.href = buildProjectUrl(this.#projectId, targetId);
        openLink.dataset.conversationId = String(targetId);
        openLink.dataset.rootId = String(conv.id);
        openLink.title = treeItem.parentLabel ? `${text}（分叉自 ${treeItem.parentLabel}）` : text;
        if (treeItem.isActive) {
          openLink.setAttribute("aria-current", "page");
        }
      }
      if (moreBtn) {
        moreBtn.dataset.conversationId = String(conv.id);
        moreBtn.dataset.targetBranchId = String(targetId);
        moreBtn.setAttribute("aria-label", `更多操作：${text}`);
      }
      return fragment;
    });

    list.replaceChildren(...nodes);
  }

  #renderMessages(
    history: readonly ChatMessageItem[],
    tail: readonly ChatMessageItem[],
    forceScrollBottom: boolean,
    isLoadingConversation: boolean,
    state: SessionSnapshotState,
  ) {
    const list = this.#messageList;
    const template = this.#messageTemplate;
    const viewport = this.#viewport;
    if (!list || !template || !viewport) return;

    if (this.#emptyState) {
      this.#emptyState.hidden = history.length + tail.length > 0 || isLoadingConversation;
    }

    const hasExplicitScroll =
      this.#scrollTargetEntryId !== null || this.#scrollAnchorEntryId !== null;
    const followBottom = !hasExplicitScroll && (forceScrollBottom || isAtBottom(viewport));
    this.#stickToBottom = followBottom;

    const tailOnly = !forceScrollBottom && history === this.#renderedHistory;
    this.#renderedHistory = history;
    const items = tailOnly ? tail : [...history, ...tail];
    const nextKeys = new Set(items.map((item) => item.key));
    let anchorNode: HTMLLIElement | null = null;
    let prevAnchorOffsetTop = 0;
    const prevScrollTop = viewport.scrollTop;
    if (!tailOnly && !forceScrollBottom && this.#scrollAnchorEntryId === null && !followBottom) {
      const survivingNodes = new Set<HTMLLIElement>();
      for (const [key, node] of this.#messageNodes) {
        if (nextKeys.has(key)) survivingNodes.add(node);
      }
      for (const child of list.children) {
        if (child instanceof HTMLLIElement && survivingNodes.has(child)) {
          anchorNode = child;
          prevAnchorOffsetTop = child.offsetTop;
          break;
        }
      }
    }

    this.#syncLoadOlderIndicator(state);

    if (!tailOnly) {
      this.#branchGroupsByEntryId.clear();
      this.#messageTextByEntryId.clear();
      this.#messageImagesByEntryId.clear();
    }
    if (forceScrollBottom) {
      for (const renderer of this.#markdownRenderers.values()) {
        renderer.destroy();
      }
      this.#markdownRenderers.clear();
      for (const renderer of this.#thinkingRenderers.values()) {
        renderer.destroy();
      }
      this.#thinkingRenderers.clear();
      for (const renderer of this.#compactionRenderers.values()) {
        renderer.destroy();
      }
      this.#compactionRenderers.clear();
      this.#messageNodes.clear();
      list.replaceChildren();
    }

    const previousKeys = tailOnly ? this.#tailKeys : this.#messageNodes.keys();
    for (const key of previousKeys) {
      if (!nextKeys.has(key)) {
        this.#messageNodes.get(key)?.remove();
        this.#messageNodes.delete(key);
        this.#markdownRenderers.get(key)?.destroy();
        this.#markdownRenderers.delete(key);
        this.#thinkingRenderers.get(key)?.destroy();
        this.#thinkingRenderers.delete(key);
        this.#compactionRenderers.get(key)?.destroy();
        this.#compactionRenderers.delete(key);
      }
    }

    const today = new Date();
    this.#tailKeys = tail.map((item) => item.key);
    let previousNode: HTMLLIElement | null =
      tailOnly && history.length ? (this.#messageNodes.get(history.at(-1)!.key) ?? null) : null;
    for (const item of items) {
      let li = this.#messageNodes.get(item.key);
      if (!li) {
        const fragment = template.content.cloneNode(true) as DocumentFragment;
        const created = fragment.querySelector<HTMLLIElement>("li");
        if (!created) continue;
        li = created;
        this.#messageNodes.set(item.key, li);
        list.insertBefore(li, previousNode === null ? list.firstChild : previousNode.nextSibling);
      } else if (previousNode === null && list.firstElementChild !== li) {
        list.insertBefore(li, list.firstChild);
      } else if (previousNode !== null && previousNode.nextElementSibling !== li) {
        list.insertBefore(li, previousNode.nextSibling);
      }

      if (item.gap) {
        const gap = item.gap;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "history-gap";
        button.textContent = "加载中间的消息";
        button.onclick = () => {
          button.disabled = true;
          void this.#session?.loadOlderEntries(gap).finally(() => {
            button.disabled = false;
          });
        };
        li.replaceChildren(button);
        previousNode = li;
        continue;
      }
      li.dataset.role = item.role;
      if (item.entryId !== undefined) {
        li.dataset.entryId = String(item.entryId);
        this.#messageTextByEntryId.set(item.entryId, item.text);
        if (item.images && item.images.length > 0) {
          this.#messageImagesByEntryId.set(item.entryId, item.images);
        }
      } else {
        delete li.dataset.entryId;
      }
      li.classList.toggle("is-error", Boolean(item.isError));
      li.classList.toggle("is-streaming", Boolean(item.streaming));
      li.classList.toggle("is-queued", item.queueMode !== undefined);
      li.classList.toggle("is-compaction", Boolean(item.compaction));
      li.classList.toggle("is-schedule-report", Boolean(item.scheduleReport));

      const forkBoundaryEl = li.querySelector<HTMLElement>("[data-msg-fork-boundary]");
      const headEl = li.querySelector<HTMLElement>("[data-msg-head]");
      const speakerEl = li.querySelector<HTMLElement>("[data-msg-speaker]");
      const metaEl = li.querySelector<HTMLElement>(
        item.compaction ? "[data-compaction-meta]" : "[data-msg-meta]",
      );
      const tagEl = li.querySelector<HTMLElement>("[data-msg-tag]");
      const actionsEl = li.querySelector<HTMLElement>("[data-msg-actions]");
      const editBranchBtn = li.querySelector<HTMLButtonElement>("[data-msg-edit-branch]");
      const forkAfterBtn = li.querySelector<HTMLButtonElement>("[data-msg-fork-after]");
      const thinkingEl = li.querySelector<HTMLDetailsElement>("[data-msg-thinking]");
      const compactionEl = li.querySelector<HTMLDetailsElement>("[data-msg-compaction]");
      const imagesEl = li.querySelector<HTMLElement>("[data-msg-images]");
      const bodyEl = li.querySelector<HTMLElement>("[data-msg-body]");
      const toolsEl = li.querySelector<HTMLElement>("[data-msg-tools]");
      const detailsEl = li.querySelector<HTMLDetailsElement>("[data-msg-details]");
      const rawEl = li.querySelector<HTMLElement>("[data-msg-raw]");
      const branchSwitcherEl = li.querySelector<HTMLElement>("[data-msg-branch-switcher]");
      const branchPrevBtn = li.querySelector<HTMLButtonElement>("[data-branch-prev]");
      const branchIndexBtn = li.querySelector<HTMLButtonElement>("[data-branch-index]");
      const branchNextBtn = li.querySelector<HTMLButtonElement>("[data-branch-next]");

      if (forkBoundaryEl) {
        if (item.forkBoundary) {
          const labelText = `↑ 以上继承自「${item.forkBoundary.fromLabel}」`;
          if (forkBoundaryEl.textContent !== labelText) {
            forkBoundaryEl.textContent = labelText;
          }
          forkBoundaryEl.hidden = false;
        } else {
          forkBoundaryEl.hidden = true;
        }
      }

      const showEditBranch = Boolean(item.canEditBranch && item.entryId !== undefined);
      const showForkAfter = Boolean(
        item.canForkAfter && (item.turnEndEntryId ?? item.entryId) !== undefined,
      );
      const copyBtn = li.querySelector<HTMLButtonElement>("[data-msg-copy]");
      const showCopy = item.role === "assistant" && item.text.length > 0;
      if (copyBtn) {
        copyBtn.hidden = !showCopy;
        copyBtn.onclick = showCopy ? () => void copyTextFromButton(copyBtn, item.text) : null;
      }
      if (actionsEl) {
        const queued = item.queuedInput;
        const own = queued && queued.authorId === this.#projectDetail?.viewerId;
        actionsEl.hidden = !(showCopy || showEditBranch || showForkAfter || own);
        if (own && !actionsEl.querySelector("[data-withdraw]")) {
          const button = document.createElement("button");
          button.type = "button";
          button.dataset.withdraw = "";
          button.textContent = "撤回到草稿";
          button.onclick = () => this.#session?.withdraw(queued.submissionId);
          actionsEl.appendChild(button);
        }
      }
      if (editBranchBtn) {
        editBranchBtn.hidden = !showEditBranch;
        if (showEditBranch && item.entryId !== undefined) {
          editBranchBtn.dataset.entryId = String(item.entryId);
        }
      }
      if (forkAfterBtn) {
        forkAfterBtn.hidden = !showForkAfter;
        const forkTarget = item.turnEndEntryId ?? item.entryId;
        if (showForkAfter && forkTarget !== undefined) {
          forkAfterBtn.dataset.entryId = String(forkTarget);
        }
      }

      if (headEl) {
        headEl.hidden = Boolean(item.compaction);
      }

      if (speakerEl && speakerEl.textContent !== item.speaker) {
        speakerEl.textContent = item.speaker;
        speakerEl.title = item.speaker;
      }
      if (metaEl) {
        const metaText = [
          item.compaction?.sourceLabel ?? item.meta,
          item.timestamp === undefined
            ? undefined
            : formatCompactMessageTime(item.timestamp, today),
        ]
          .filter(Boolean)
          .join(" · ");
        if (metaEl.textContent !== metaText) metaEl.textContent = metaText;
        metaEl.hidden = metaText.length === 0;
      }
      if (tagEl) {
        const tagText = item.streaming
          ? "生成中"
          : item.queueMode
            ? item.queueMode === "steer"
              ? "排队中 · 引导当前任务"
              : "排队中 · 任务结束后跟进"
            : item.isError
              ? item.scheduleReport !== undefined
                ? "异常"
                : "调用失败"
              : "";
        tagEl.textContent = tagText;
        tagEl.hidden = tagText.length === 0;
      }
      if (thinkingEl) {
        this.#renderThinking(item.key, thinkingEl, item.thinking, Boolean(item.streaming));
      }
      if (compactionEl) {
        this.#renderCompaction(item.key, compactionEl, item.compaction);
      }
      if (imagesEl) {
        this.#renderMessageImages(imagesEl, item.images, "用户上传的图片");
      }
      if (bodyEl) {
        bodyEl.hidden = item.text.length === 0;
        const useMarkdown =
          item.scheduleReport !== undefined ||
          ((item.role === "assistant" || item.role === "user") && !item.isError);
        if (useMarkdown) {
          bodyEl.classList.add("md-prose");
          let renderer = this.#markdownRenderers.get(item.key);
          if (!renderer) {
            renderer = new MarkdownStreamRenderer(
              bodyEl,
              () => {
                if (this.#stickToBottom) {
                  const vp = this.#viewport;
                  if (vp) vp.scrollTop = vp.scrollHeight;
                }
              },
              item.role === "assistant" && item.scheduleReport === undefined,
            );
            this.#markdownRenderers.set(item.key, renderer);
          }
          const allowHtml = item.role !== "user" || item.scheduleReport !== undefined;
          renderer.update(item.text, { streaming: Boolean(item.streaming), allowHtml });
        } else {
          const oldRenderer = this.#markdownRenderers.get(item.key);
          if (oldRenderer) {
            oldRenderer.destroy();
            this.#markdownRenderers.delete(item.key);
          }
          bodyEl.classList.remove("md-prose");
          if (bodyEl.textContent !== item.text) {
            bodyEl.textContent = item.text;
          }
        }
      }
      if (toolsEl) {
        const template = this.#toolCallTemplate;
        if (template) renderToolCalls(toolsEl, item.toolCalls ?? [], template);
      }
      if (detailsEl && rawEl) {
        const hasDetail = Boolean(item.errorDetail);
        detailsEl.hidden = !hasDetail;
        if (!hasDetail) {
          detailsEl.open = false;
          if (rawEl.textContent !== "") rawEl.textContent = "";
        } else if (rawEl.textContent !== item.errorDetail) {
          rawEl.textContent = item.errorDetail ?? "";
        }
      }

      if (branchSwitcherEl && branchPrevBtn && branchIndexBtn && branchNextBtn) {
        const group = item.branchGroup;
        if (group !== undefined && group.branches.length > 1) {
          this.#branchGroupsByEntryId.set(group.forkAtEntryId, group);
          branchSwitcherEl.hidden = false;
          const total = group.branches.length;
          const currentPos = group.activeIndex + 1;
          const indexLabel = `${currentPos} / ${total}`;
          if (branchIndexBtn.textContent !== indexLabel) {
            branchIndexBtn.textContent = indexLabel;
          }
          branchIndexBtn.dataset.forkAtEntryId = String(group.forkAtEntryId);
          branchPrevBtn.dataset.forkAtEntryId = String(group.forkAtEntryId);
          branchNextBtn.dataset.forkAtEntryId = String(group.forkAtEntryId);
          branchPrevBtn.disabled = group.activeIndex <= 0;
          branchNextBtn.disabled = group.activeIndex >= total - 1;
        } else {
          branchSwitcherEl.hidden = true;
        }
      }

      previousNode = li;
    }

    let scrolledToTarget = false;

    if (this.#scrollAnchorEntryId !== null) {
      const anchorId = this.#scrollAnchorEntryId;
      const targetEl = list.querySelector<HTMLElement>(`li[data-entry-id="${anchorId}"]`);
      if (targetEl) {
        const offset = this.#scrollAnchorOffsetTop ?? 96;
        viewport.scrollTop = Math.max(0, targetEl.offsetTop - offset);
        this.#scrollAnchorEntryId = null;
        this.#scrollAnchorOffsetTop = null;
      }
    } else if (
      this.#scrollTargetEntryId !== null &&
      !isLoadingConversation &&
      (this.#scrollTargetConversationId === null ||
        state.activeConversationId === this.#scrollTargetConversationId)
    ) {
      const targetId = this.#scrollTargetEntryId;
      const targetEl = list.querySelector<HTMLElement>(`li[data-entry-id="${targetId}"]`);
      if (targetEl) {
        this.#clearScrollTarget();
        this.#syncLoadOlderIndicator(state);
        scrolledToTarget = true;
        void this.#scrollToAndFlash(targetEl);
      } else {
        this.#scheduleAutoLoadCheck();
      }
    } else if (followBottom) {
      viewport.scrollTop = viewport.scrollHeight;
    }

    if (
      !scrolledToTarget &&
      !followBottom &&
      this.#scrollAnchorEntryId === null &&
      anchorNode !== null &&
      anchorNode.isConnected
    ) {
      const delta = anchorNode.offsetTop - prevAnchorOffsetTop;
      if (delta !== 0) {
        viewport.scrollTop = Math.max(0, prevScrollTop + delta);
      }
    }

    if (
      !isLoadingConversation &&
      state.hasOlder &&
      !state.loadingOlder &&
      (this.#topSentinelVisible || viewport.scrollTop <= AUTO_LOAD_TOP_THRESHOLD_PX)
    ) {
      this.#scheduleAutoLoadCheck();
    }
  }

  #clearScrollTarget() {
    this.#scrollTargetEntryId = null;
    this.#scrollTargetConversationId = null;
  }

  #syncLoadOlderIndicator(state: SessionSnapshotState) {
    const wrap = this.#loadOlderWrap;
    if (!wrap) return;
    wrap.hidden = !state.hasOlder && this.#scrollTargetEntryId === null;
    const status = this.#loadOlderStatus;
    if (!status) return;
    const searchingTarget = this.#scrollTargetEntryId !== null;
    status.hidden = !(state.loadingOlder || searchingTarget);
    status.textContent = searchingTarget ? "正在定位历史消息…（Esc取消）" : "加载历史消息…";
  }

  #failScrollTarget(state: SessionSnapshotState) {
    this.#clearScrollTarget();
    this.#syncLoadOlderIndicator(state);
    this.#localRuntimeError = TREE_TARGET_NOT_FOUND;
    this.#setRuntimeBanner(this.#localRuntimeError);
  }

  async #scrollToAndFlash(targetEl: HTMLElement) {
    const viewport = this.#viewport;
    if (!viewport) return;
    const token = ++this.#scrollFlashToken;
    this.#programmaticScrolling = true;
    try {
      await scrollIntoViewAsync(targetEl, { behavior: "smooth", block: "center" }, viewport);
    } finally {
      if (token === this.#scrollFlashToken) {
        this.#programmaticScrolling = false;
      }
    }
    if (token !== this.#scrollFlashToken || !targetEl.isConnected) return;
    targetEl.classList.remove("is-flash");
    void targetEl.offsetWidth;
    targetEl.classList.add("is-flash");
    if (viewport.scrollTop <= AUTO_LOAD_TOP_THRESHOLD_PX) {
      this.#scheduleAutoLoadCheck();
    }
  }

  #scheduleAutoLoadCheck() {
    if (this.#autoLoadRafId !== null) return;
    this.#autoLoadRafId = window.requestAnimationFrame(() => {
      this.#autoLoadRafId = null;
      this.#maybeAutoLoadOlder();
    });
  }

  #revealTarget(): boolean {
    if (!this.#session || this.#scrollTargetEntryId === null) return false;
    const state = this.#session.state;
    if (state.connection !== "connected") return false;
    if (
      state.pendingConversationId !== null &&
      state.pendingConversationId !== state.activeConversationId
    ) {
      return false;
    }
    if (
      this.#scrollTargetConversationId !== null &&
      state.activeConversationId !== this.#scrollTargetConversationId
    ) {
      return false;
    }
    const list = this.#messageList;
    if (!list) return false;
    const targetId = this.#scrollTargetEntryId;
    const targetEl = list.querySelector<HTMLElement>(`li[data-entry-id="${targetId}"]`);
    if (targetEl) {
      this.#clearScrollTarget();
      this.#syncLoadOlderIndicator(state);
      void this.#scrollToAndFlash(targetEl);
      return true;
    }
    if (state.loadingOlder || this.#revealing === targetId) return true;
    this.#revealing = targetId;
    const session = this.#session;
    void session.reveal(targetId).then(() => {
      if (this.#revealing === targetId) this.#revealing = null;
      if (
        this.#session === session &&
        session.state.activeConversationId === state.activeConversationId &&
        this.#scrollTargetEntryId === targetId
      )
        this.#failScrollTarget(session.state);
    });
    return true;
  }

  #maybeAutoLoadOlder() {
    if (!this.#session) return;
    const state = this.#session.state;
    if (state.connection !== "connected") return;
    if (state.activeConversationId === null) return;
    if (
      state.pendingConversationId !== null &&
      state.pendingConversationId !== state.activeConversationId
    ) {
      return;
    }
    if (this.#scrollTargetEntryId !== null) {
      if (this.#revealTarget()) return;
    }
    if (this.#programmaticScrolling) return;
    if (!state.hasOlder || state.loadingOlder) return;
    if (this.#olderLoadRequireScroll || Date.now() < this.#olderLoadBlockedUntil) return;
    const viewport = this.#viewport;
    if (!viewport || viewport.clientHeight === 0) return;
    if (viewport.scrollTop > AUTO_LOAD_TOP_THRESHOLD_PX) return;
    this.#session.loadOlderEntries();
  }

  #syncThinkingSlider(
    levels: readonly ThinkingLevel[],
    activeLevel: ThinkingLevel,
    disabled: boolean,
  ) {
    const control = this.#thinkingControl;
    const slider = this.#thinkingSlider;
    const trigger = this.#thinkingValue;
    if (!control || !slider || !trigger) return;

    trigger.hidden = levels.length === 0 || (levels.length === 1 && levels[0] === "off");
    trigger.disabled = disabled || levels.length <= 1;
    slider.disabled = trigger.disabled;
    if (trigger.disabled && control.matches(":popover-open")) control.hidePopover();
    if (trigger.hidden) return;

    slider.max = String(levels.length - 1);
    slider.value = String(Math.max(0, levels.indexOf(activeLevel)));
    const ticks = this.#thinkingTicks;
    const ticksKey = levels.join(",");
    if (ticks && this.#renderedTicksKey !== ticksKey) {
      this.#renderedTicksKey = ticksKey;
      const dots = levels.map((lvl) => {
        const dot = document.createElement("span");
        dot.className = "thinking-tick";
        dot.dataset.level = lvl;
        return dot;
      });
      ticks.replaceChildren(...dots);
    }
    this.#renderThinkingLevel(slider, activeLevel);
  }

  #applySliderVisualVars(slider: HTMLInputElement, min: number, max: number, value: number) {
    slider.style.setProperty("--attr-min", String(min));
    slider.style.setProperty("--attr-max", String(max));
    slider.style.setProperty("--control-value", String(value));
  }

  #onThinkingInput() {
    const slider = this.#thinkingSlider;
    if (!slider || slider.disabled) return;
    const level = this.#activeThinkingLevels[slider.valueAsNumber];
    if (level === undefined) return;
    this.#previewThinkingLevel = level;
    this.#renderThinkingLevel(slider, level);
  }

  #renderThinkingLevel(slider: HTMLInputElement, level: ThinkingLevel) {
    const trigger = this.#thinkingValue;
    const control = this.#thinkingControl;
    if (!trigger || !control) return;
    if (trigger.textContent !== level) trigger.textContent = level;
    trigger.title = `思考等级：${level}`;
    trigger.ariaLabel = trigger.title;
    const index = slider.valueAsNumber;
    this.#applySliderVisualVars(slider, 0, Number(slider.max), index);
    control.dataset.thinkingActive = level === "off" ? "false" : "true";
    slider.setAttribute("aria-valuetext", level);

    const ticks = this.#thinkingTicks;
    if (ticks) {
      const tickChildren = ticks.children;
      for (let i = 0; i < tickChildren.length; i += 1) {
        const dot = tickChildren[i];
        if (!(dot instanceof HTMLElement)) continue;
        dot.classList.toggle("is-filled", level !== "off" && i <= index);
        dot.classList.toggle("is-current", i === index);
      }
    }
  }

  #onThinkingChange() {
    const slider = this.#thinkingSlider;
    if (!slider || !this.#session) return;

    const levels = this.#activeThinkingLevels;
    if (levels.length <= 1) return;

    const index = Math.min(levels.length - 1, Math.max(0, Number(slider.value) || 0));
    const nextLevel = levels[index] ?? "off";
    this.#sliderDragging = false;
    this.#previewThinkingLevel = undefined;

    const { activeConversationId, pendingConversationId } = this.#session.state;
    if (pendingConversationId !== null && activeConversationId !== pendingConversationId) {
      this.#renderSession();
      return;
    }

    if (activeConversationId === null) {
      this.#draftThinkingLevel = nextLevel;
      this.#renderSession();
      return;
    }

    if (this.#session.setThinkingLevel(nextLevel)) {
      this.#pendingThinkingLevel = nextLevel;
    }
    this.#renderSession();
  }

  #renderThinking(
    key: string,
    detailsEl: HTMLDetailsElement,
    thinking: ThinkingView | undefined,
    streaming: boolean,
  ) {
    const labelEl = detailsEl.querySelector<HTMLElement>("[data-thinking-summary-label]");
    const previewEl = detailsEl.querySelector<HTMLElement>("[data-thinking-preview]");
    const metaEl = detailsEl.querySelector<HTMLElement>("[data-thinking-meta]");
    const contentEl = detailsEl.querySelector<HTMLElement>("[data-thinking-content]");
    const noteEl = detailsEl.querySelector<HTMLElement>("[data-thinking-note]");

    if (!thinking) {
      detailsEl.hidden = true;
      detailsEl.open = false;
      delete detailsEl.dataset.active;
      delete detailsEl.dataset.userToggled;
      const oldRenderer = this.#thinkingRenderers.get(key);
      if (oldRenderer) {
        oldRenderer.destroy();
        this.#thinkingRenderers.delete(key);
      }
      if (contentEl && contentEl.childElementCount > 0) {
        contentEl.replaceChildren();
      }
      return;
    }

    detailsEl.hidden = false;
    const isActive = Boolean(thinking.active);
    syncLiveDetails(detailsEl, isActive);

    if (labelEl) {
      const labelText = isActive
        ? "思考中…"
        : thinking.text.length > 0
          ? "思考过程"
          : thinking.redacted
            ? "思考过程（已隐藏）"
            : "已完成思考";
      if (labelEl.textContent !== labelText) {
        labelEl.textContent = labelText;
      }
    }

    if (previewEl) {
      const preview =
        !isActive && thinking.text.length > 0 ? extractThinkingPreview(thinking.text) : "";
      previewEl.hidden = preview.length === 0;
      if (previewEl.textContent !== preview) {
        previewEl.textContent = preview;
      }
    }

    if (metaEl) {
      const metaParts = [
        thinking.level,
        thinking.tokens !== undefined ? formatTokenCount(thinking.tokens) : undefined,
      ].filter((part): part is string => part !== undefined);
      const metaText = metaParts.join(" · ");
      metaEl.hidden = metaText.length === 0;
      if (metaEl.textContent !== metaText) {
        metaEl.textContent = metaText;
      }
    }

    if (contentEl) {
      if (thinking.text.length > 0) {
        contentEl.hidden = false;
        let renderer = this.#thinkingRenderers.get(key);
        if (!renderer) {
          renderer = new MarkdownStreamRenderer(contentEl, () => {
            if (this.#stickToBottom) {
              const vp = this.#viewport;
              if (vp) vp.scrollTop = vp.scrollHeight;
            }
          });
          this.#thinkingRenderers.set(key, renderer);
        }
        renderer.update(thinking.text, {
          streaming: streaming && isActive,
          scrollContainer: detailsEl.open ? contentEl.closest(".thinking-body") : null,
        });
      } else {
        contentEl.hidden = true;
        const oldRenderer = this.#thinkingRenderers.get(key);
        if (oldRenderer) {
          oldRenderer.destroy();
          this.#thinkingRenderers.delete(key);
        }
        if (contentEl.childElementCount > 0) {
          contentEl.replaceChildren();
        }
      }
    }

    if (noteEl) {
      const noteText =
        thinking.redacted && thinking.text.length > 0
          ? "部分思考内容已隐藏。"
          : thinking.redacted
            ? "思考内容已隐藏，仍会保留在上下文中。"
            : thinking.text.length === 0 && isActive
              ? "等待思考摘要…"
              : thinking.text.length === 0 && thinking.tokens !== undefined
                ? "模型未返回思考摘要。"
                : "";
      noteEl.hidden = noteText.length === 0;
      if (noteEl.textContent !== noteText) {
        noteEl.textContent = noteText;
      }
    }
  }

  #resolveChatImageSrc(img: ChatMessageImage): string | null {
    if (img.mediaRef !== undefined) {
      return resolveMediaImageUrl(this.#projectId, img.mediaRef, img.mimeType);
    }
    if (img.data !== undefined && img.data.length > 0) {
      return createImageDataUrl(img.mimeType, img.data);
    }
    return null;
  }

  #renderMessageImages(
    container: HTMLElement,
    images: readonly ChatMessageImage[] | undefined,
    altPrefix = "图片",
  ) {
    if (!images || images.length === 0) {
      if (!container.hidden) {
        container.hidden = true;
        container.replaceChildren();
        delete container.dataset.imageSig;
      }
      return;
    }

    const sig =
      altPrefix +
      "::" +
      images
        .map((img) => {
          if (img.mediaRef?.kind === "entry") {
            return `entry:${img.mediaRef.entryId}:${img.mediaRef.index}:${img.mediaRef.token}:${img.mimeType}`;
          }
          if (img.mediaRef?.kind === "inbox") {
            return `inbox:${img.mediaRef.conversationId}:${img.mediaRef.submissionId}:${img.mediaRef.index}:${img.mediaRef.token}:${img.mimeType}`;
          }
          const data = img.data ?? "";
          return `inline:${img.mimeType}:${data.length}:${data.slice(0, 24)}`;
        })
        .join("|");
    container.hidden = false;
    if (container.dataset.imageSig === sig) return;
    container.dataset.imageSig = sig;

    const fragment = document.createDocumentFragment();
    for (const [index, img] of images.entries()) {
      const src = this.#resolveChatImageSrc(img);
      if (src === null) continue;
      const alt = `${altPrefix} ${index + 1}`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "msg-image-btn";
      btn.dataset.action = "preview-image";
      btn.dataset.imageSrc = src;
      btn.dataset.imageAlt = alt;
      btn.setAttribute("aria-label", `查看大图 ${index + 1}`);

      const el = document.createElement("img");
      el.className = "msg-image-thumb";
      el.src = src;
      el.alt = alt;
      el.loading = "lazy";
      el.decoding = "async";

      btn.appendChild(el);
      fragment.appendChild(btn);
    }
    container.replaceChildren(fragment);
  }

  #openImageLightbox(src: string, alt = "图片预览") {
    const dialog = this.#imageLightbox;
    const img = this.#imageLightboxImg;
    if (!dialog || !img || !src) return;
    img.src = src;
    img.alt = alt;

    const shareBtn = this.#imageLightboxShareBtn;
    if (shareBtn) {
      delete shareBtn.dataset.sharing;
      shareBtn.removeAttribute("aria-busy");
      if (isShareableImageSrc(src)) {
        shareBtn.dataset.shareUrl = src;
        shareBtn.dataset.shareAlt = alt;
        shareBtn.setAttribute("aria-label", `分享图片：${alt}`);
        shareBtn.hidden = false;
      } else {
        delete shareBtn.dataset.shareUrl;
        delete shareBtn.dataset.shareAlt;
        shareBtn.hidden = true;
      }
    }

    if (!dialog.open) {
      dialog.showModal();
    }
  }

  #clearPendingImages() {
    this.#imageLoadController.abort();
    this.#imageLoadController = new AbortController();
    this.#imageQueue = null;
    this.#pendingImages = [];
    this.#renderComposerAttachments();
  }

  #removePendingImage(imageId: string) {
    this.#pendingImages = this.#pendingImages.filter((item) => item.id !== imageId);
    this.#saveDraft();
    this.#localRuntimeError = null;
    this.#renderComposerAttachments();
    this.#renderSession();
  }

  #renderComposerAttachments() {
    const container = this.#composerAttachments;
    if (!container) return;
    if (this.#pendingImages.length === 0) {
      container.hidden = true;
      container.replaceChildren();
      return;
    }

    container.hidden = false;
    const fragment = document.createDocumentFragment();
    for (const image of this.#pendingImages) {
      const item = document.createElement("div");
      item.className = "attachment-chip";

      const previewBtn = document.createElement("button");
      previewBtn.type = "button";
      previewBtn.className = "attachment-thumb-btn";
      previewBtn.dataset.action = "preview-image";
      previewBtn.dataset.imageSrc = image.previewUrl;
      previewBtn.dataset.imageAlt = image.name;
      previewBtn.setAttribute("aria-label", `预览图片：${image.name}`);

      const thumb = document.createElement("img");
      thumb.className = "attachment-thumb";
      thumb.src = image.previewUrl;
      thumb.alt = image.name;
      thumb.decoding = "async";
      previewBtn.appendChild(thumb);

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "attachment-remove-btn";
      removeBtn.dataset.action = "remove-pending-image";
      removeBtn.dataset.imageId = image.id;
      removeBtn.setAttribute("aria-label", `移除图片：${image.name}`);
      removeBtn.textContent = "×";

      item.appendChild(previewBtn);
      item.appendChild(removeBtn);
      fragment.appendChild(item);
    }
    container.replaceChildren(fragment);
  }

  #getActiveBashMode(): ParsedBashInput | null {
    if (this.#pendingForkEdit !== null) return null;
    const raw = this.#chatInput?.value ?? "";
    return parseComposerBashInput(raw);
  }

  #getActiveEnvTarget():
    | {
        readonly conversationId: number | null;
        readonly grantId: string;
        readonly cwd: string;
        readonly revoked: boolean;
      }
    | undefined {
    const state = this.#session?.state;
    if (!state) return undefined;
    const effectiveConversationId = state.pendingConversationId ?? state.activeConversationId;
    const info = this.#getConversationEnvStatus(state, effectiveConversationId);
    return {
      conversationId: effectiveConversationId,
      grantId: info.grantId,
      cwd: info.cwd,
      revoked: info.revoked,
    };
  }

  #syncBashMode(isLoadingConversation = false) {
    const bashMode = this.#getActiveBashMode();
    const box = this.#composerBox;

    if (bashMode === null) {
      if (box) delete box.dataset.bashMode;
    } else if (box) {
      box.dataset.bashMode = bashMode.excludeFromContext ? "exclude" : "context";
    }

    this.#syncSendMode();
    this.#syncComposerImageState(isLoadingConversation);
  }

  #syncSendMode() {
    const bashMode = this.#getActiveBashMode();
    const steering = bashMode === null && this.#lastWasBusy && this.#pendingForkEdit === null;
    const followUp = this.#followUpBtn;
    if (followUp) followUp.hidden = !steering;
    const send = this.#sendBtn;
    if (!send) return;
    const label = send.querySelector(".composer-btn-label");
    if (bashMode !== null) {
      if (label) label.textContent = "运行";
      send.ariaLabel = "运行命令";
      const action = bashMode.excludeFromContext
        ? "运行命令（不加入上下文）"
        : "运行命令（结果加入上下文）";
      send.title = this.#coarsePointerQuery.matches ? action : `${action}（Enter）`;
      return;
    }
    if (label) label.textContent = steering ? "引导" : "发送";
    send.ariaLabel = steering ? "引导当前任务" : "发送消息";
    const action = steering ? "本轮回复和工具调用结束后引导下一轮" : "发送消息";
    send.title = this.#coarsePointerQuery.matches
      ? action
      : `${action}（Enter发送，Shift+Enter换行）`;
  }

  #imageCountError(count: number): string | null {
    if (!count) return null;
    if (!this.#activeCatalogModel?.supportsImages)
      return "当前模型不支持图片，请切换模型或移除图片。";
    const limit = this.#activeCatalogModel.maxPromptImages;
    return limit !== undefined && count > limit
      ? `当前模型最多支持${limit}张图片，请减少图片数量或切换模型。`
      : null;
  }

  #syncComposerImageState(isLoadingConversation = false) {
    const hasImages = this.#pendingImages.length > 0;
    const imageError = this.#imageCountError(this.#pendingImages.length);
    const bashMode = this.#getActiveBashMode();
    const bashRunning = this.#session?.state.activeBash !== null;
    const uploadingFiles = this.#activeUploads.size > 0;

    if (this.#attachMenuBtn) {
      this.#attachMenuBtn.disabled = isLoadingConversation;
    }

    if (this.#attachImageBtn) {
      const addError = this.#imageCountError(this.#pendingImages.length + 1);
      this.#attachImageBtn.disabled = isLoadingConversation || addError !== null;
      this.#attachImageBtn.title = addError ?? "添加图片（支持粘贴或拖拽）";
    }

    if (this.#attachFileBtn) {
      this.#attachFileBtn.disabled = isLoadingConversation || this.#activeEnvRevoked;
      this.#attachFileBtn.title = this.#activeEnvRevoked
        ? "执行环境已被撤销，无法上传"
        : "上传文件到当前执行环境目录（上限 100 MiB，支持拖拽）";
    }

    if (this.#composerImageNotice) {
      if (this.#imageQueue !== null) {
        this.#composerImageNotice.textContent = "正在处理图片…";
        this.#composerImageNotice.dataset.tone = "info";
        this.#composerImageNotice.hidden = false;
      } else if (bashMode !== null && hasImages) {
        this.#composerImageNotice.textContent = "运行命令前请移除图片。";
        this.#composerImageNotice.dataset.tone = "warning";
        this.#composerImageNotice.hidden = false;
      } else if (imageError !== null) {
        this.#composerImageNotice.textContent = imageError;
        this.#composerImageNotice.dataset.tone = "warning";
        this.#composerImageNotice.hidden = false;
      } else {
        this.#composerImageNotice.hidden = true;
        this.#composerImageNotice.textContent = "";
        delete this.#composerImageNotice.dataset.tone;
      }
    }

    const disabled =
      this.#drafts?.busy(this.#scope) ||
      isLoadingConversation ||
      this.#imageQueue !== null ||
      uploadingFiles ||
      imageError !== null ||
      this.#activeEnvRevoked ||
      (bashMode !== null && (bashMode.command.length === 0 || hasImages || bashRunning));
    if (this.#sendBtn) this.#sendBtn.disabled = disabled;
    if (this.#followUpBtn) this.#followUpBtn.disabled = disabled;
  }

  #updateFileAutocomplete() {
    const input = this.#chatInput;
    const session = this.#session;
    if (!input || !session) {
      this.#closeFileAutocomplete();
      return;
    }
    const envTarget = this.#getActiveEnvTarget();
    if (!envTarget || envTarget.revoked) {
      this.#closeFileAutocomplete();
      return;
    }

    const cursor = input.selectionStart ?? 0;
    if (cursor !== (input.selectionEnd ?? cursor)) {
      this.#closeFileAutocomplete();
      return;
    }

    const mention = findAtMentionToken(input.value, cursor);
    if (mention === null) {
      this.#closeFileAutocomplete();
      return;
    }

    const sameQuery = this.#fileMention?.query === mention.query;
    this.#fileMention = mention;
    if (sameQuery && this.#filePopover?.matches(":popover-open")) {
      return;
    }

    if (this.#fileSearchTimer !== null) {
      window.clearTimeout(this.#fileSearchTimer);
      this.#fileSearchTimer = null;
    }
    this.#fileSearchLoading = true;
    this.#renderFilePopover();
    this.#showFilePopover();

    const token = ++this.#fileSearchToken;
    const query = mention.query;
    const draftGrantId =
      session.state.activeConversationId === null ? envTarget.grantId : undefined;
    const draftCwd = session.state.activeConversationId === null ? envTarget.cwd : undefined;

    this.#fileSearchTimer = window.setTimeout(() => {
      this.#fileSearchTimer = null;
      void session
        .searchFiles({
          query,
          limit: FILE_SEARCH_LIMIT,
          envGrantId: draftGrantId,
          envCwd: draftCwd,
        })
        .then((result) => {
          if (token !== this.#fileSearchToken || this.#fileMention === null) return;
          this.#fileSearchLoading = false;
          this.#fileMatches = result?.matches ?? [];
          this.#fileActiveIndex = 0;
          this.#renderFilePopover();
          this.#showFilePopover();
        });
    }, FILE_SEARCH_DEBOUNCE_MS);
  }

  #showFilePopover() {
    const popover = this.#filePopover;
    const input = this.#chatInput;
    if (!popover || !input) return;

    if (!CSS.supports("position-area", "block-start")) {
      const box = this.#composerBox;
      if (box) {
        const rect = box.getBoundingClientRect();
        popover.style.inset = "auto";
        popover.style.left = `${Math.round(rect.left)}px`;
        popover.style.bottom = `${Math.round(window.innerHeight - rect.top + 8)}px`;
        popover.style.width = `${Math.round(Math.min(rect.width, 576))}px`;
      }
    } else {
      popover.style.removeProperty("inset");
      popover.style.removeProperty("left");
      popover.style.removeProperty("bottom");
      popover.style.removeProperty("width");
    }

    if (!popover.matches(":popover-open")) {
      popover.showPopover();
    }
    input.setAttribute("aria-expanded", "true");
  }

  #closeFileAutocomplete() {
    if (this.#fileSearchTimer !== null) {
      window.clearTimeout(this.#fileSearchTimer);
      this.#fileSearchTimer = null;
    }
    this.#fileSearchToken += 1;
    this.#fileMention = null;
    this.#fileMatches = [];
    this.#fileActiveIndex = 0;
    this.#fileSearchLoading = false;
    const popover = this.#filePopover;
    if (popover?.matches(":popover-open")) {
      popover.hidePopover();
    }
    const input = this.#chatInput;
    if (input) {
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }
  }

  #renderFilePopover() {
    const list = this.#filePopoverList;
    const empty = this.#filePopoverEmpty;
    const hint = this.#filePopoverHint;
    const input = this.#chatInput;
    if (!list || !empty) return;

    if (hint) {
      hint.textContent = this.#fileSearchLoading ? "搜索中…" : "↑↓ 选择 · Tab / Enter 补全";
    }

    if (this.#fileMatches.length === 0) {
      list.replaceChildren();
      empty.textContent = this.#fileSearchLoading ? "正在搜索文件…" : "未找到匹配项";
      empty.hidden = false;
      input?.removeAttribute("aria-activedescendant");
      return;
    }

    empty.hidden = true;
    const clampedIndex = Math.max(0, Math.min(this.#fileActiveIndex, this.#fileMatches.length - 1));
    this.#fileActiveIndex = clampedIndex;

    const fragment = document.createDocumentFragment();
    let activeOptionEl: HTMLButtonElement | null = null;

    this.#fileMatches.forEach((match, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = `composer-file-opt-${idx}`;
      btn.className = "file-option";
      btn.setAttribute("role", "option");
      btn.tabIndex = -1;
      btn.dataset.fileOptionIndex = String(idx);
      const selected = idx === clampedIndex;
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      if (selected) activeOptionEl = btn;

      const pathSpan = document.createElement("span");
      pathSpan.className = "file-option-path";
      const displayPath = match.dir ? `${match.path}/` : match.path;
      const markSet = match.marks && match.marks.length > 0 ? new Set(match.marks) : null;
      if (markSet === null) {
        pathSpan.textContent = displayPath;
      } else {
        let plain = "";
        const flushPlain = () => {
          if (plain.length > 0) {
            pathSpan.appendChild(document.createTextNode(plain));
            plain = "";
          }
        };
        for (let i = 0; i < displayPath.length; i += 1) {
          const ch = displayPath[i] ?? "";
          if (markSet.has(i)) {
            flushPlain();
            const mark = document.createElement("span");
            mark.className = "file-option-match";
            mark.textContent = ch;
            pathSpan.appendChild(mark);
          } else {
            plain += ch;
          }
        }
        flushPlain();
      }
      btn.appendChild(pathSpan);

      if (match.dir) {
        const kind = document.createElement("span");
        kind.className = "file-option-kind";
        kind.textContent = "目录";
        btn.appendChild(kind);
      }

      fragment.appendChild(btn);
    });

    list.replaceChildren(fragment);
    if (activeOptionEl !== null) {
      const selectedEl = activeOptionEl as HTMLButtonElement;
      input?.setAttribute("aria-activedescendant", selectedEl.id);
      selectedEl.scrollIntoView({ block: "nearest" });
    }
  }

  #acceptFileMatch(match: FileSearchMatchItem) {
    const input = this.#chatInput;
    const mention = this.#fileMention;
    if (!input || !mention) return;

    const inserted = formatAtMentionInsert(match.path, match.dir);
    const nextValue = `${input.value.slice(0, mention.start)}${inserted}${input.value.slice(mention.end)}`;
    const nextCursor = mention.start + inserted.length;
    input.value = nextValue;
    this.#saveDraft();
    input.setSelectionRange(nextCursor, nextCursor);
    input.focus();

    this.#syncBashMode();
    if (match.dir) {
      this.#fileMention = null;
      this.#updateFileAutocomplete();
    } else {
      this.#closeFileAutocomplete();
    }
  }

  #setupAttachMenu(signal: AbortSignal) {
    const trigger = this.#attachMenuBtn;
    const menu = this.#attachMenu;
    const list = this.#attachMenuList;
    if (!trigger || !menu || !list) return;

    const getEnabledItems = (): HTMLButtonElement[] =>
      [...list.querySelectorAll<HTMLButtonElement>("button")].filter((btn) => !btn.disabled);

    if (!("focusGroup" in HTMLElement.prototype)) {
      list.setAttribute("role", "menu");
      for (const item of list.querySelectorAll<HTMLButtonElement>("button")) {
        item.setAttribute("role", "menuitem");
      }
      list.addEventListener(
        "keydown",
        (event) => {
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
          const items = getEnabledItems();
          if (items.length === 0) return;
          const current = items.indexOf(document.activeElement as HTMLButtonElement);
          let next: number;
          if (event.key === "Home") {
            next = 0;
          } else if (event.key === "End") {
            next = items.length - 1;
          } else if (current < 0) {
            next = event.key === "ArrowUp" ? items.length - 1 : 0;
          } else {
            next = (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
          }
          event.preventDefault();
          event.stopImmediatePropagation();
          items[next]?.focus({ preventScroll: true });
        },
        { capture: true, signal },
      );
    }

    trigger.addEventListener(
      "pointerdown",
      () => {
        this.#attachMenuPointerDown = true;
      },
      { signal },
    );
    trigger.addEventListener(
      "click",
      () => {
        if (!menu.matches(":popover-open")) {
          this.#attachMenuEnterOnOpen = !this.#attachMenuPointerDown;
        }
        this.#attachMenuPointerDown = false;
      },
      { signal },
    );
    trigger.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "ArrowDown") return;
        event.preventDefault();
        if (menu.matches(":popover-open")) {
          getEnabledItems()[0]?.focus({ preventScroll: true });
        } else {
          this.#attachMenuEnterOnOpen = true;
          this.#attachMenuPointerDown = false;
          menu.showPopover();
        }
      },
      { signal },
    );
    menu.addEventListener(
      "toggle",
      (event) => {
        const open = (event as ToggleEvent).newState === "open";
        trigger.setAttribute("aria-expanded", String(open));
        if (open && this.#attachMenuEnterOnOpen) {
          this.#attachMenuEnterOnOpen = false;
          getEnabledItems()[0]?.focus({ preventScroll: true });
        } else {
          this.#attachMenuEnterOnOpen = false;
        }
      },
      { signal },
    );
    menu.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          menu.hidePopover();
          trigger.focus({ preventScroll: true });
        }
      },
      { signal },
    );
  }

  #mountUploadRow(upload: ActiveEnvUpload) {
    const container = this.#composerUploads;
    if (!container) return;

    const row = document.createElement("div");
    row.className = "upload-item";
    row.dataset.uploadId = upload.id;

    const head = document.createElement("div");
    head.className = "upload-head";

    const name = document.createElement("span");
    name.className = "upload-name";
    name.textContent = upload.filename;
    name.title = upload.filename;

    const meta = document.createElement("span");
    meta.className = "upload-meta";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "upload-cancel-btn";
    cancelBtn.dataset.action = "cancel-env-upload";
    cancelBtn.dataset.uploadId = upload.id;
    cancelBtn.textContent = "×";
    cancelBtn.ariaLabel = `取消上传 ${upload.filename}`;
    cancelBtn.title = "取消上传";

    head.appendChild(name);
    head.appendChild(meta);
    head.appendChild(cancelBtn);

    const progress = document.createElement("progress");
    progress.className = "upload-progress";
    progress.max = 100;
    progress.ariaLabel = `正在上传 ${upload.filename}`;

    row.appendChild(head);
    row.appendChild(progress);
    container.appendChild(row);
    container.hidden = false;

    upload.rowEl = row;
    upload.metaEl = meta;
    upload.progressEl = progress;
    this.#updateUploadRow(upload);
  }

  #updateUploadRow(upload: ActiveEnvUpload) {
    const meta = upload.metaEl;
    const progress = upload.progressEl;
    if (!meta || !progress) return;

    if (upload.phase === "finalizing") {
      meta.textContent = "写入环境中…";
      progress.removeAttribute("value");
      return;
    }

    if (upload.total <= 0) {
      meta.textContent = "上传中…";
      progress.removeAttribute("value");
      return;
    }

    const pct = Math.min(100, Math.max(0, Math.round((upload.loaded / upload.total) * 100)));
    meta.textContent = `${pct}% · ${formatBytes(upload.loaded)} / ${formatBytes(upload.total)}`;
    progress.value = pct;
  }

  #unmountUploadRow(upload: ActiveEnvUpload) {
    upload.rowEl?.remove();
    this.#activeUploads.delete(upload.id);
    const container = this.#composerUploads;
    if (container && this.#activeUploads.size === 0) {
      container.hidden = true;
    }
    this.#syncComposerImageState();
  }

  #appendUploadedFileMention(filename: string) {
    const input = this.#chatInput;
    if (!input) return;
    const mention = formatAtMentionInsert(filename, false);
    const current = input.value;
    const needsLeadingSpace = current.length > 0 && !/\s$/.test(current);
    const addition = `${needsLeadingSpace ? " " : ""}${mention}`;
    const prevStart = input.selectionStart;
    const prevEnd = input.selectionEnd;
    const wasAtEnd =
      document.activeElement !== input ||
      ((prevStart ?? current.length) === current.length &&
        (prevEnd ?? current.length) === current.length);

    input.value = `${current}${addition}`;
    this.#saveDraft();
    if (wasAtEnd) {
      const end = input.value.length;
      input.setSelectionRange(end, end);
    } else if (prevStart !== null && prevEnd !== null) {
      input.setSelectionRange(prevStart, prevEnd);
    }
    this.#syncBashMode();
  }

  async #uploadEnvFiles(files: readonly File[]) {
    if (files.length === 0 || !this.#projectId || !this.#session) return;

    const envTarget = this.#getActiveEnvTarget();
    if (!envTarget || envTarget.revoked) {
      this.#localRuntimeError = "执行环境已被撤销，无法上传。";
      this.#renderSession();
      return;
    }

    const projectId = this.#projectId;
    const targetConversationId = envTarget.conversationId;
    const draftGrantId = targetConversationId === null ? envTarget.grantId : undefined;
    const draftCwd = targetConversationId === null ? envTarget.cwd : undefined;

    const validFiles: File[] = [];
    let firstError: string | null = null;
    for (const file of files) {
      if (file.size > MAX_ENV_UPLOAD_BYTES) {
        firstError ??= `文件「${file.name}」超过 100 MiB 上限，无法上传。`;
        continue;
      }
      validFiles.push(file);
    }

    if (firstError !== null) {
      this.#localRuntimeError = firstError;
      this.#renderSession();
    }
    if (validFiles.length === 0) return;

    const entries: ActiveEnvUpload[] = validFiles.map((file) => {
      const upload: ActiveEnvUpload = {
        id: `upload-${++this.#uploadSeq}`,
        filename: file.name,
        total: file.size,
        targetConversationId,
        controller: new AbortController(),
        loaded: 0,
        phase: "uploading",
      };
      this.#activeUploads.set(upload.id, upload);
      this.#mountUploadRow(upload);
      return upload;
    });
    this.#syncComposerImageState();

    const results = await Promise.allSettled(
      entries.map(async (upload, idx) => {
        const file = validFiles[idx]!;
        try {
          const uploaded = await apiClient.uploadProjectEnvFile(projectId, {
            file,
            conversationId: targetConversationId ?? undefined,
            envGrantId: draftGrantId,
            envCwd: draftCwd,
            signal: upload.controller.signal,
            onProgress: ({ loaded, total, phase }) => {
              if (!this.#activeUploads.has(upload.id)) return;
              upload.loaded = loaded;
              if (total > 0) upload.total = total;
              upload.phase = phase;
              this.#updateUploadRow(upload);
            },
          });
          if (!this.isConnected) return null;
          const activeId =
            this.#session?.state.pendingConversationId ??
            this.#session?.state.activeConversationId ??
            null;
          if (activeId === upload.targetConversationId) {
            this.#appendUploadedFileMention(uploaded.filename);
          }
          return uploaded;
        } finally {
          this.#unmountUploadRow(upload);
        }
      }),
    );

    if (!this.isConnected) return;

    let uploadError: string | null = firstError;
    let uploadedCount = 0;

    for (let i = 0; i < results.length; i += 1) {
      const outcome = results[i]!;
      if (outcome.status === "fulfilled") {
        if (outcome.value !== null) {
          uploadedCount += 1;
        }
      } else {
        const reason = outcome.reason;
        if (reason instanceof UnauthorizedError) return;
        if (reason instanceof DOMException && reason.name === "AbortError") continue;
        const message =
          reason instanceof ApiError || reason instanceof Error
            ? reason.message
            : "上传文件失败，请重试。";
        uploadError ??= `上传「${entries[i]!.filename}」失败：${message}`;
      }
    }

    if (uploadError !== null) {
      this.#localRuntimeError = uploadError;
      this.#renderSession();
    } else if (uploadedCount > 0 && this.#localRuntimeError !== null) {
      this.#localRuntimeError = null;
      this.#renderSession();
    }
  }

  async #prepareComposerImage(source: File | ChatMessageImage, index: number, signal: AbortSignal) {
    if (source instanceof File) return compressPromptImage(source);
    if (source.data) {
      return createPendingImageFromStored({ mimeType: source.mimeType, data: source.data }, index);
    }
    const url = this.#resolveChatImageSrc(source);
    if (!url) throw new Error(`无法加载历史图片${index + 1}。`);
    return loadPendingImageFromUrl(url, source.mimeType, index, signal);
  }

  #queueImages(sources: readonly File[] | readonly ChatMessageImage[]) {
    if (sources.length === 0) return;
    const { signal } = this.#imageLoadController;
    // Serialize picker, paste, drop and fork loads so batches share one size budget.
    if (!this.#imageQueue) this.#localRuntimeError = null;
    const task = (this.#imageQueue ?? Promise.resolve())
      .then(async () => {
        if (signal.aborted) return;
        // Restore edited messages even if the new model requires removing some images before sending.
        if (sources[0] instanceof File) {
          const error = this.#imageCountError(this.#pendingImages.length + sources.length);
          if (error) {
            this.#localRuntimeError ??= error;
            return;
          }
        }
        let pending = this.#pendingImages;
        let total = pending.reduce((sum, item) => sum + item.data.length, 0);
        for (const [index, source] of sources.entries()) {
          if (signal.aborted) return;
          try {
            const image = await this.#prepareComposerImage(source, index, signal);
            if (signal.aborted) return;
            // Removing a thumbnail replaces the list while compression is in progress.
            if (pending !== this.#pendingImages) {
              pending = this.#pendingImages;
              total = pending.reduce((sum, item) => sum + item.data.length, 0);
            }
            if (total + image.data.length > MAX_PROMPT_IMAGES_TOTAL_BASE64_CHARACTERS) {
              this.#localRuntimeError ??= "部分图片未添加：图片总大小超限，请减少图片数量。";
              continue;
            }
            total += image.data.length;
            pending.push(image);
          } catch (error) {
            if (signal.aborted) return;
            this.#localRuntimeError ??=
              error instanceof Error ? error.message : "图片处理失败，请尝试其他图片。";
          }
        }
      })
      .finally(() => {
        if (this.#imageQueue !== task) return;
        this.#imageQueue = null;
        this.#saveDraft();
        this.#renderComposerAttachments();
        this.#renderSession();
      });
    this.#imageQueue = task;
    this.#syncComposerImageState();
  }

  #onPaste(event: ClipboardEvent) {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const imageFiles: File[] = [];
    const otherFiles: File[] = [];
    for (const item of clipboard.items) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (!file) continue;
      if (item.type.startsWith("image/")) {
        imageFiles.push(file);
      } else {
        otherFiles.push(file);
      }
    }
    if (imageFiles.length === 0 && otherFiles.length === 0) return;
    if (!clipboard.getData("text/plain")) {
      event.preventDefault();
    }
    if (imageFiles.length > 0) {
      this.#queueImages(imageFiles);
    }
    if (otherFiles.length > 0) {
      void this.#uploadEnvFiles(otherFiles);
    }
  }

  #hasFileDragPayload(event: DragEvent): boolean {
    const types = event.dataTransfer?.types;
    return types !== undefined && Array.from(types).includes("Files");
  }

  #onComposerDragEnter(event: DragEvent) {
    if (!this.#hasFileDragPayload(event)) return;
    event.preventDefault();
    this.#dragDepth++;
    if (this.#composerBox) {
      this.#composerBox.dataset.dragActive = "true";
    }
  }

  #onComposerDragOver(event: DragEvent) {
    if (!this.#hasFileDragPayload(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect =
        this.#activeCatalogModel?.supportsImages || !this.#activeEnvRevoked ? "copy" : "none";
    }
  }

  #onComposerDragLeave(event: DragEvent) {
    if (!this.#hasFileDragPayload(event)) return;
    this.#dragDepth = Math.max(0, this.#dragDepth - 1);
    if (this.#dragDepth === 0 && this.#composerBox) {
      delete this.#composerBox.dataset.dragActive;
    }
  }

  #onComposerDrop(event: DragEvent) {
    this.#dragDepth = 0;
    if (this.#composerBox) {
      delete this.#composerBox.dataset.dragActive;
    }
    if (!this.#hasFileDragPayload(event)) return;
    event.preventDefault();
    const files = event.dataTransfer?.files ? [...event.dataTransfer.files] : [];
    if (files.length === 0) return;

    if (!this.#activeCatalogModel?.supportsImages) {
      void this.#uploadEnvFiles(files);
      return;
    }

    const imageFiles: File[] = [];
    const otherFiles: File[] = [];
    for (const file of files) {
      if (isImageFile(file)) {
        imageFiles.push(file);
      } else {
        otherFiles.push(file);
      }
    }
    if (imageFiles.length > 0) {
      this.#queueImages(imageFiles);
    }
    if (otherFiles.length > 0) {
      void this.#uploadEnvFiles(otherFiles);
    }
  }

  #onTextareaKeydown(event: KeyboardEvent) {
    const isComposing = event.isComposing || event.keyCode === 229;
    if (this.#filePopover?.matches(":popover-open")) {
      if (event.key === "Escape") {
        event.preventDefault();
        this.#closeFileAutocomplete();
        return;
      }
      if (!isComposing && this.#fileMatches.length > 0) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          this.#fileActiveIndex = (this.#fileActiveIndex + 1) % this.#fileMatches.length;
          this.#renderFilePopover();
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          this.#fileActiveIndex =
            (this.#fileActiveIndex - 1 + this.#fileMatches.length) % this.#fileMatches.length;
          this.#renderFilePopover();
          return;
        }
        if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
          const selected = this.#fileMatches[this.#fileActiveIndex];
          if (selected !== undefined) {
            event.preventDefault();
            this.#acceptFileMatch(selected);
            return;
          }
        }
      }
    }

    if (event.key === "Escape" && !isComposing && this.#session?.state.activeBash !== null) {
      event.preventDefault();
      this.#session?.abortBash();
      return;
    }

    if (event.key === "Enter" && !event.shiftKey) {
      // Safari may fire compositionend before the confirming Enter (keyCode 229).
      if (isComposing) return;
      if (this.#coarsePointerQuery.matches && !event.altKey) return;
      event.preventDefault();
      this.#composerForm?.requestSubmit(event.altKey ? this.#followUpBtn : this.#sendBtn);
    }
  }

  async #send(command: Parameters<PiSessionClient["submit"]>[0]) {
    const session = this.#session;
    const scope = this.#scope;
    const drafts = this.#drafts;
    if (!session || drafts.busy(scope)) return;
    this.#saveDraft();
    const id = drafts.begin(scope, JSON.stringify(command));
    this.#restoreDraft();
    this.#chatInput?.focus();
    try {
      await session.submit(command, id);
      drafts.finish(scope, "accepted");
      if (
        session === this.#session &&
        scope === this.#scope &&
        command.type === "conversation.fork"
      )
        this.#setPendingForkEdit(null);
    } catch (e) {
      drafts.finish(scope, e instanceof Disconnected ? "unknown" : "rejected");
      if (session === this.#session && scope === this.#scope) {
        this.#restoreDraft();
        this.#localRuntimeError = (e as Error).message;
      }
    }
    if (session === this.#session) this.#renderSession();
  }

  #onSubmit(event: SubmitEvent) {
    event.preventDefault();
    const input = this.#chatInput;
    if (!input || !this.#session) return;
    if (this.#imageQueue !== null || this.#activeUploads.size > 0) return;

    const content = input.value.trim();
    const images = this.#pendingImages;
    if (!content && images.length === 0) return;

    const { activeConversationId, pendingConversationId } = this.#session.state;
    if (pendingConversationId !== null && activeConversationId !== pendingConversationId) {
      return;
    }

    const bashMode = this.#getActiveBashMode();
    if (bashMode !== null) {
      if (bashMode.command.length === 0) return;
      if (images.length > 0) {
        this.#localRuntimeError = "运行命令前请移除图片。";
        this.#renderSession();
        return;
      }
      if (this.#session.state.activeBash !== null) {
        this.#localRuntimeError = "命令执行中，请等待或停止。";
        this.#renderSession();
        return;
      }
      const isDraft = activeConversationId === null;
      if (!isDraft && this.#activeEnvRevoked) {
        this.#localRuntimeError = "执行环境已被撤销，请分叉至云端沙盒。";
        this.#renderSession();
        return;
      }
      const draftModel = isDraft ? (this.#draftModel ?? this.#resolveFallbackModel()) : undefined;
      const draftThinkingLevel =
        isDraft && draftModel !== undefined
          ? clampThinkingLevelForLevels(
              getModelThinkingLevels(this.#providers, draftModel),
              this.#draftThinkingLevel ?? this.#resolveDefaultThinkingLevel(this.#session.state),
            )
          : undefined;
      const draftEnv = isDraft ? this.#resolveDraftEnvSelection() : undefined;

      this.#localRuntimeError = null;
      void this.#send({
        type: "bash.exec",
        conversationId: activeConversationId ?? undefined,
        command: bashMode.command,
        excludeFromContext: bashMode.excludeFromContext,
        model: draftModel,
        thinkingLevel: draftThinkingLevel,
        envGrantId: draftEnv?.grantId,
        envCwd: draftEnv?.cwd,
      });
      return;
    }

    const imageError = this.#imageCountError(images.length);
    if (imageError !== null) {
      this.#localRuntimeError = imageError;
      this.#renderSession();
      return;
    }

    const totalImageChars = images.reduce((sum, item) => sum + item.data.length, 0);
    if (totalImageChars > MAX_PROMPT_IMAGES_TOTAL_BASE64_CHARACTERS) {
      this.#localRuntimeError = "图片总大小超限，请减少图片数量。";
      this.#renderSession();
      return;
    }

    const imagePayloads = images.map((item) => ({
      mimeType: item.mimeType,
      data: item.data,
    }));

    if (this.#pendingForkEdit !== null) {
      const pending = this.#pendingForkEdit;
      this.#localRuntimeError = null;
      void this.#send({
        type: "conversation.fork",
        ...pending,
        mode: "branch",
        initialPrompt: content || undefined,
        initialImages: imagePayloads,
      });
      return;
    }

    const isDraft = activeConversationId === null;
    const draftModel = isDraft ? (this.#draftModel ?? this.#resolveFallbackModel()) : undefined;

    if (isDraft && draftModel === undefined) {
      this.#localRuntimeError = "请先选择模型。";
      this.#renderSession();
      return;
    }

    const draftThinkingLevel = isDraft
      ? clampThinkingLevelForLevels(
          getModelThinkingLevels(this.#providers, draftModel),
          this.#draftThinkingLevel ?? this.#resolveDefaultThinkingLevel(this.#session.state),
        )
      : undefined;

    const draftEnv = isDraft ? this.#resolveDraftEnvSelection() : undefined;

    if (!isDraft && this.#activeEnvRevoked) {
      this.#localRuntimeError = "执行环境已被撤销，请分叉至云端沙盒。";
      this.#renderSession();
      return;
    }

    this.#localRuntimeError = null;
    void this.#send({
      type: "prompt.submit",
      conversationId: activeConversationId ?? undefined,
      content: content || undefined,
      model: draftModel,
      thinkingLevel: draftThinkingLevel,
      images: imagePayloads.length ? imagePayloads : undefined,
      envGrantId: draftEnv?.grantId,
      envCwd: draftEnv?.cwd,
      whenBusy: event.submitter === this.#followUpBtn ? "followUp" : "steer",
    });
  }

  #onModelChange() {
    const select = this.#modelSelect;
    if (!select || !this.#session) return;
    const { activeConversationId, pendingConversationId } = this.#session.state;
    if (pendingConversationId !== null && activeConversationId !== pendingConversationId) {
      this.#renderSession();
      return;
    }
    const parsed = decodeModelKey(select.value);
    const conversationId = activeConversationId;

    if (conversationId === null) {
      this.#draftModel = parsed ?? undefined;
      if (this.#draftThinkingLevel !== undefined) {
        this.#draftThinkingLevel = clampThinkingLevelForLevels(
          getModelThinkingLevels(this.#providers, this.#draftModel),
          this.#draftThinkingLevel,
        );
      }
      this.#renderSession();
      return;
    }

    if (!parsed) return;

    if (this.#session.setModel(parsed)) {
      this.#pendingModel = parsed;
      this.#pendingThinkingLevel = undefined;
    }
    this.#renderSession();
  }

  #openConvMenu(trigger: HTMLButtonElement, conversationId: number) {
    const menu = this.#convMenu;
    if (!menu) return;

    const isSameOpen = menu.matches(":popover-open") && this.#menuTrigger === trigger;
    if (isSameOpen) {
      menu.hidePopover();
      return;
    }

    if (menu.matches(":popover-open")) {
      this.#menuTrigger?.setAttribute("aria-expanded", "false");
      menu.hidePopover();
    }

    this.#menuTrigger = trigger;
    this.#menuConversationId = conversationId;

    if (!CSS.supports("position-area", "block-end")) {
      const rect = trigger.getBoundingClientRect();
      menu.style.inset = "auto";
      menu.style.top = `${Math.round(rect.bottom + 4)}px`;
      menu.style.left = `${Math.round(Math.min(rect.left, window.innerWidth - 140))}px`;
    } else {
      menu.style.removeProperty("top");
      menu.style.removeProperty("left");
    }

    (menu.showPopover as (options?: { source?: HTMLElement }) => void)({ source: trigger });
  }

  #openBranchPopover(trigger: HTMLButtonElement, forkAtEntryId: number) {
    const popover = this.#branchPopover;
    const list = this.#branchPopoverList;
    const group = this.#branchGroupsByEntryId.get(forkAtEntryId);
    if (!popover || !list || !group) return;

    const isSameOpen = popover.matches(":popover-open") && this.#branchPopoverTrigger === trigger;
    if (isSameOpen) {
      popover.hidePopover();
      return;
    }
    if (popover.matches(":popover-open")) {
      popover.hidePopover();
    }

    this.#branchPopoverTrigger = trigger;
    const buttons = group.branches.map((branch, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "branch-popover-item";
      if (idx === group.activeIndex) btn.classList.add("is-active");
      btn.dataset.action = "pick-inline-branch";
      btn.dataset.conversationId = String(branch.id);
      btn.dataset.forkAtEntryId = String(forkAtEntryId);

      const idxEl = document.createElement("span");
      idxEl.className = "branch-popover-num";
      idxEl.textContent = `${idx + 1}`;

      const labelEl = document.createElement("span");
      labelEl.className = "branch-popover-label";
      labelEl.textContent = branch.title?.trim() || (idx === 0 ? "主分支" : `分支 #${branch.id}`);

      btn.appendChild(idxEl);
      btn.appendChild(labelEl);
      if (idx === group.activeIndex) {
        const cur = document.createElement("span");
        cur.className = "branch-popover-tag";
        cur.textContent = "当前";
        btn.appendChild(cur);
      }
      return btn;
    });
    list.replaceChildren(...buttons);

    if (!CSS.supports("position-area", "block-end")) {
      const rect = trigger.getBoundingClientRect();
      popover.style.inset = "auto";
      popover.style.top = `${Math.round(rect.bottom + 6)}px`;
      popover.style.left = `${Math.round(Math.min(rect.left, window.innerWidth - 220))}px`;
    } else {
      popover.style.removeProperty("top");
      popover.style.removeProperty("left");
    }

    (popover.showPopover as (options?: { source?: HTMLElement }) => void)({ source: trigger });
  }

  #switchInlineBranch(forkAtEntryId: number, targetConversationId: number) {
    const li = this.#messageList?.querySelector<HTMLElement>(
      `li[data-entry-id="${forkAtEntryId}"]`,
    );
    const viewport = this.#viewport;
    if (li && viewport) {
      this.#scrollAnchorEntryId = forkAtEntryId;
      this.#scrollAnchorOffsetTop = li.offsetTop - viewport.scrollTop;
    }
    this.#openConversation(targetConversationId);
  }

  #onRenameSubmit(event: SubmitEvent) {
    event.preventDefault();
    const id = this.#editingConversationId;
    const form = this.#renameForm;
    if (id === null || !form || !this.#session) return;
    const title = String(new FormData(form).get("title") ?? "").trim();
    if (!title) return;
    if (this.#session.renameConversation(id, title)) {
      this.#renameDialog?.hidePopover();
    }
  }

  #onClick(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    const summary = event.target.closest(".thinking-summary");
    if (summary?.parentElement instanceof HTMLDetailsElement) {
      summary.parentElement.dataset.userToggled = "true";
      return;
    }
    const mediaAnchor = event.target.closest<HTMLAnchorElement>(".md-prose a[href]");
    if (
      mediaAnchor &&
      !event.defaultPrevented &&
      event.button === 0 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey &&
      isShareableMediaLink(mediaAnchor.href)
    ) {
      event.preventDefault();
      void shareMediaLink(mediaAnchor);
      return;
    }

    const actionEl = event.target.closest<HTMLElement>("[data-action]");
    if (!actionEl) return;

    if (actionEl.dataset.action === "copy-code" && actionEl instanceof HTMLButtonElement) {
      void copyCodeFromButton(actionEl);
      return;
    }

    if (actionEl.dataset.action === "share-image" && actionEl instanceof HTMLButtonElement) {
      void shareImageFromButton(actionEl);
      return;
    }

    if (!this.#session) return;

    switch (actionEl.dataset.action) {
      case "new-conversation":
        this.#startDraft();
        this.#setSidebarOpen(false);
        this.#chatInput?.focus();
        break;
      case "open-conversation": {
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        event.preventDefault();
        const id = Number(actionEl.dataset.conversationId);
        if (Number.isSafeInteger(id) && id > 0) {
          this.#openConversation(id);
          this.#setSidebarOpen(false);
        }
        break;
      }
      case "open-conv-menu": {
        const id = Number(actionEl.dataset.conversationId);
        if (actionEl instanceof HTMLButtonElement && Number.isSafeInteger(id) && id > 0) {
          this.#openConvMenu(actionEl, id);
        }
        break;
      }
      case "open-conv-tree": {
        const rootId = this.#menuConversationId;
        const targetBranchId = Number(this.#menuTrigger?.dataset.targetBranchId);
        this.#convMenu?.hidePopover();
        if (rootId === null) return;
        const openId =
          Number.isSafeInteger(targetBranchId) && targetBranchId > 0 ? targetBranchId : rootId;
        this.#openConversation(openId);
        this.#setTreeOpen(true);
        break;
      }
      case "fork-conv-standalone": {
        const rootId = this.#menuConversationId;
        const targetBranchId = Number(this.#menuTrigger?.dataset.targetBranchId);
        this.#convMenu?.hidePopover();
        if (rootId === null) return;
        const activeId = this.#session.state.activeConversationId;
        const activeConv =
          activeId === null
            ? undefined
            : this.#session.state.conversations.find((c) => c.id === activeId);
        const sourceId =
          activeConv?.rootId === rootId
            ? activeConv.id
            : Number.isSafeInteger(targetBranchId) && targetBranchId > 0
              ? targetBranchId
              : rootId;
        this.#session.forkConversation({
          conversationId: sourceId,
          mode: "fork",
        });
        this.#setSidebarOpen(false);
        break;
      }
      case "rename-conversation": {
        const id = this.#menuConversationId;
        this.#convMenu?.hidePopover();
        if (id === null || !this.#renameDialog || !this.#renameForm) return;
        const conv = this.#session.state.conversations.find((item) => item.id === id);
        if (!conv) return;
        this.#editingConversationId = id;
        const input = this.#renameForm.querySelector<HTMLInputElement>("#rename-conv-input");
        if (input) input.value = conversationLabel(conv);
        this.#renameDialog.showPopover();
        input?.focus();
        input?.select();
        break;
      }
      case "delete-conversation": {
        const id = this.#menuConversationId;
        this.#convMenu?.hidePopover();
        if (id === null || !this.#deleteDialog) return;
        const conv = this.#session.state.conversations.find((item) => item.id === id);
        if (!conv) return;
        const branchCount = this.#session.state.conversations.filter(
          (c) => c.rootId === conv.rootId,
        ).length;
        this.#deletingConversationId = id;
        this.#deletingCascade = true;
        if (this.#deleteTitle)
          this.#deleteTitle.textContent = `删除对话「${conversationLabel(conv)}」？`;
        if (this.#deleteCopy) {
          this.#deleteCopy.textContent =
            branchCount > 1
              ? `对话及其全部${branchCount}个分支将被永久删除，无法恢复。`
              : "对话记录将被永久删除，无法恢复。";
        }
        this.#deleteDialog.showPopover();
        break;
      }
      case "confirm-delete-conversation": {
        const id = this.#deletingConversationId;
        if (id === null) return;
        this.#session.deleteConversation(id, this.#deletingCascade);
        this.#deleteDialog?.hidePopover();
        break;
      }
      case "pick-images": {
        this.#attachMenu?.hidePopover();
        this.#imageInput?.click();
        break;
      }
      case "pick-files": {
        this.#attachMenu?.hidePopover();
        this.#fileInput?.click();
        break;
      }
      case "cancel-env-upload": {
        const uploadId = actionEl.dataset.uploadId;
        if (uploadId) {
          this.#activeUploads.get(uploadId)?.controller.abort();
        }
        break;
      }
      case "compact-context": {
        const btn = this.#usageCompactBtn;
        if (btn?.disabled || this.#compactRequestPending) return;
        const contextUsage = this.#cachedContextUsage;
        if (contextUsage?.compacting) return;
        if (this.#session.compactConversation()) {
          this.#compactRequestPending = true;
          this.#renderSession();
        }
        break;
      }
      case "remove-pending-image": {
        const imageId = actionEl.dataset.imageId;
        if (imageId) {
          this.#removePendingImage(imageId);
        }
        break;
      }
      case "preview-image": {
        const src = actionEl.dataset.imageSrc;
        if (src) {
          this.#openImageLightbox(src, actionEl.dataset.imageAlt ?? "图片预览");
        }
        break;
      }
      case "edit-branch-message": {
        const entryId = Number(actionEl.dataset.entryId);
        const convId = this.#session.state.activeConversationId;
        if (!Number.isSafeInteger(entryId) || entryId <= 0 || convId === null) return;
        const originalText = this.#messageTextByEntryId.get(entryId) ?? "";
        const originalImages = this.#messageImagesByEntryId.get(entryId) ?? [];
        this.#setPendingForkEdit({ conversationId: convId, beforeEntryId: entryId });
        if (this.#chatInput?.value || this.#pendingImages.length) break;
        this.#clearPendingImages();
        this.#queueImages(originalImages);
        const input = this.#chatInput;
        if (input) {
          input.value = originalText;
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
        }
        break;
      }
      case "cancel-fork-edit": {
        this.#setPendingForkEdit(null);
        this.#chatInput?.focus();
        break;
      }
      case "fork-after-message": {
        const entryId = Number(actionEl.dataset.entryId);
        const convId = this.#session.state.activeConversationId;
        if (!Number.isSafeInteger(entryId) || entryId <= 0 || convId === null) return;
        this.#setPendingForkEdit(null);
        this.#session.forkConversation({
          conversationId: convId,
          atEntryId: entryId,
          mode: "branch",
        });
        this.#chatInput?.focus();
        break;
      }
      case "switch-branch-prev":
      case "switch-branch-next": {
        const forkAt = Number(actionEl.dataset.forkAtEntryId);
        const group = this.#branchGroupsByEntryId.get(forkAt);
        if (!group) return;
        const delta = actionEl.dataset.action === "switch-branch-prev" ? -1 : 1;
        const nextBranch = group.branches[group.activeIndex + delta];
        if (nextBranch) {
          this.#switchInlineBranch(forkAt, nextBranch.id);
        }
        break;
      }
      case "open-branch-popover": {
        const forkAt = Number(actionEl.dataset.forkAtEntryId);
        if (actionEl instanceof HTMLButtonElement && Number.isSafeInteger(forkAt) && forkAt > 0) {
          this.#openBranchPopover(actionEl, forkAt);
        }
        break;
      }
      case "pick-inline-branch": {
        const targetId = Number(actionEl.dataset.conversationId);
        const forkAt = Number(actionEl.dataset.forkAtEntryId);
        this.#branchPopover?.hidePopover();
        if (Number.isSafeInteger(targetId) && targetId > 0) {
          this.#switchInlineBranch(forkAt, targetId);
        }
        break;
      }
      case "close-tree-panel":
        this.#setTreeOpen(false, true);
        break;
      case "tree-select-branch": {
        const branchId = Number(actionEl.dataset.conversationId);
        if (Number.isSafeInteger(branchId) && branchId > 0) {
          this.#openConversation(branchId);
          if (!(this.#wideTreeQuery?.matches ?? false)) {
            this.#setTreeOpen(false);
          }
        }
        break;
      }
      case "tree-select-node": {
        const branchId = Number(actionEl.dataset.conversationId);
        const entryId = Number(actionEl.dataset.entryId);
        if (!Number.isSafeInteger(branchId) || branchId <= 0) return;
        if (Number.isSafeInteger(entryId) && entryId > 0) {
          this.#scrollTargetEntryId = entryId;
          this.#scrollTargetConversationId = branchId;
          if (this.#localRuntimeError === TREE_TARGET_NOT_FOUND) {
            this.#localRuntimeError = null;
            this.#setRuntimeBanner(null);
          }
          this.#olderLoadBlockedUntil = 0;
          this.#olderLoadRequireScroll = false;
        } else {
          this.#clearScrollTarget();
        }
        if (this.#session.state.activeConversationId === branchId) {
          this.#revealTarget();
        } else {
          this.#openConversation(branchId);
        }
        if (!(this.#wideTreeQuery?.matches ?? false)) {
          this.#setTreeOpen(false);
        }
        break;
      }
      case "tree-fork-node": {
        const branchId = Number(actionEl.dataset.conversationId);
        const entryId = Number(actionEl.dataset.entryId);
        if (
          Number.isSafeInteger(branchId) &&
          branchId > 0 &&
          Number.isSafeInteger(entryId) &&
          entryId > 0
        ) {
          this.#setPendingForkEdit(null);
          this.#session.forkConversation({
            conversationId: branchId,
            atEntryId: entryId,
            mode: "branch",
          });
          if (!(this.#wideTreeQuery?.matches ?? false)) {
            this.#setTreeOpen(false);
          }
          this.#chatInput?.focus();
        }
        break;
      }
      case "tree-fork-standalone": {
        const branchId = Number(actionEl.dataset.conversationId);
        if (Number.isSafeInteger(branchId) && branchId > 0) {
          this.#setPendingForkEdit(null);
          this.#session.forkConversation({
            conversationId: branchId,
            mode: "fork",
          });
          if (!(this.#wideTreeQuery?.matches ?? false)) {
            this.#setTreeOpen(false);
          }
        }
        break;
      }
      case "tree-rename-branch": {
        const branchId = Number(actionEl.dataset.conversationId);
        if (
          !Number.isSafeInteger(branchId) ||
          branchId <= 0 ||
          !this.#renameDialog ||
          !this.#renameForm
        ) {
          return;
        }
        const conv = this.#session.state.conversations.find((item) => item.id === branchId);
        if (!conv) return;
        this.#editingConversationId = branchId;
        const input = this.#renameForm.querySelector<HTMLInputElement>("#rename-conv-input");
        if (input) input.value = conversationLabel(conv);
        this.#renameDialog.showPopover();
        input?.focus();
        input?.select();
        break;
      }
      case "tree-delete-branch": {
        const branchId = Number(actionEl.dataset.conversationId);
        if (!Number.isSafeInteger(branchId) || branchId <= 0 || !this.#deleteDialog) return;
        const conv = this.#session.state.conversations.find((item) => item.id === branchId);
        if (!conv) return;
        this.#deletingConversationId = branchId;
        this.#deletingCascade = false;
        if (this.#deleteTitle)
          this.#deleteTitle.textContent = `删除分支「${conversationLabel(conv)}」？`;
        if (this.#deleteCopy) this.#deleteCopy.textContent = "分支记录将被永久删除，无法恢复。";
        this.#deleteDialog.showPopover();
        break;
      }
      case "abort-run":
        if (this.#session.state.activeBash !== null) {
          this.#session.abortBash();
        }
        if (isConversationBusy(this.#session.state.view)) {
          this.#session.abort();
        }
        break;
      case "select-env-grant": {
        const nextGrantId = actionEl.dataset.grantId ?? "";
        if (nextGrantId.length > 0) {
          this.#applyEnvSelection(nextGrantId);
        }
        break;
      }
      case "fork-reset-env": {
        const convId = this.#session.state.activeConversationId;
        if (convId === null) return;
        this.#setPendingForkEdit(null);
        this.#session.forkConversation({
          conversationId: convId,
          mode: "fork",
          resetEnv: true,
        });
        this.#chatInput?.focus();
        break;
      }
    }
  }

  #resolveAvailableEnvGrants(state: SessionSnapshotState): readonly ProjectEnvGrantSummary[] {
    if (state.envGrants.length > 0 || state.connection === "connected") {
      return state.envGrants;
    }
    const sandbox = this.#projectDetail?.sandbox;
    const builtinSummary: ProjectEnvGrantSummary = {
      id: sandbox?.id ?? BUILTIN_SANDBOX_ENV_ID,
      hostId: sandbox?.id ?? BUILTIN_SANDBOX_ENV_ID,
      alias: sandbox?.alias ?? BUILTIN_SANDBOX_ALIAS,
      hostName: sandbox?.hostName ?? BUILTIN_SANDBOX_HOST_NAME,
      defaultCwd: sandbox?.defaultCwd ?? BUILTIN_SANDBOX_DEFAULT_CWD,
      grantedBy: "system",
      grantedByName: "项目内置",
      online: true,
      os: sandbox?.os ?? "linux",
      arch: sandbox?.arch ?? "arm64",
      builtin: true,
    };
    return [
      builtinSummary,
      ...(this.#projectDetail?.envGrants ?? []).map((item) => ({
        id: item.id,
        hostId: item.hostId,
        alias: item.alias,
        hostName: item.hostName,
        defaultCwd: item.defaultCwd,
        grantedBy: item.grantedBy,
        grantedByName: item.grantedByName,
        kind: item.kind,
        online: item.online,
        os: item.os || undefined,
        arch: item.arch || undefined,
      })),
    ];
  }

  #resolveDefaultThinkingLevel(state: SessionSnapshotState): ThinkingLevel {
    return (
      state.defaultThinkingLevel ?? this.#projectDetail?.settings.defaultThinkingLevel ?? "off"
    );
  }

  #resolveDefaultEnvGrantId(state: SessionSnapshotState): string {
    const grants = this.#resolveAvailableEnvGrants(state);
    const candidate =
      state.connection === "connected"
        ? state.defaultEnvGrantId
        : (this.#projectDetail?.settings.defaultEnvGrantId ?? state.defaultEnvGrantId);
    if (grants.some((item) => item.id === candidate)) {
      return candidate;
    }
    return BUILTIN_SANDBOX_ENV_ID;
  }

  #resolveDraftEnvSelection(): { readonly grantId: string; readonly cwd?: string } | undefined {
    if (!this.#session) return undefined;
    const state = this.#session.state;
    const grants = this.#resolveAvailableEnvGrants(state);
    if (grants.length === 0) return undefined;

    let grantId: string;
    if (this.#draftEnvGrantId === undefined) {
      grantId = this.#resolveDefaultEnvGrantId(state);
    } else if (!grants.some((item) => item.id === this.#draftEnvGrantId)) {
      grantId = this.#resolveDefaultEnvGrantId(state);
    } else {
      grantId = this.#draftEnvGrantId;
    }

    const cwd = this.#draftEnvCwd?.trim();
    return cwd ? { grantId, cwd } : { grantId };
  }

  #getConversationEnvStatus(state: SessionSnapshotState, effectiveConversationId: number | null) {
    const grants = this.#resolveAvailableEnvGrants(state);
    const activeSummary =
      effectiveConversationId === null
        ? undefined
        : state.conversations.find((item) => item.id === effectiveConversationId);

    const hasEntries =
      effectiveConversationId !== null &&
      state.activeConversationId === effectiveConversationId &&
      (state.items.length > 0 ||
        (state.view?.entries.length ?? 0) > 0 ||
        state.view?.before !== undefined);

    const locked = effectiveConversationId !== null && hasEntries;

    let grantId: string;
    let cwd: string | undefined;
    if (effectiveConversationId === null) {
      const draft = this.#resolveDraftEnvSelection();
      grantId = draft?.grantId ?? BUILTIN_SANDBOX_ENV_ID;
      cwd = draft?.cwd ?? undefined;
    } else {
      grantId = activeSummary?.envGrantId ?? BUILTIN_SANDBOX_ENV_ID;
      cwd = activeSummary?.envCwd;
    }

    const grant = grants.find((item) => item.id === grantId);
    const revoked = grant === undefined;

    return {
      grants,
      locked,
      grantId,
      grant,
      revoked,
      cwd: cwd?.trim() || grant?.defaultCwd || "",
      rawCwd: cwd ?? "",
    };
  }

  #syncEnvControl(
    state: SessionSnapshotState,
    effectiveConversationId: number | null,
    isLoadingConversation: boolean,
  ) {
    const info = this.#getConversationEnvStatus(state, effectiveConversationId);
    this.#activeEnvRevoked = info.revoked && effectiveConversationId !== null;
    if (this.#envRevokedBar) this.#envRevokedBar.hidden = !this.#activeEnvRevoked;

    const btn = this.#envTrigger;
    if (!btn) return;
    btn.disabled = isLoadingConversation;
    const name = info.grant?.alias ?? "环境已撤销";
    const dot = btn.querySelector<HTMLElement>("[data-env-context-dot]");
    if (dot) {
      if (info.grant) dot.dataset.status = info.grant.online ? "online" : "offline";
      else dot.dataset.status = "revoked";
    }
    const label = btn.querySelector("[data-env-context-label]");
    if (label && label.textContent !== name) label.textContent = name;
    const cwd = btn.querySelector<HTMLElement>("[data-env-context-cwd]");
    if (cwd) {
      cwd.hidden = !info.grant || !info.cwd;
      if (cwd.textContent !== info.cwd) cwd.textContent = info.cwd;
    }
    const parts = [`执行环境：${name}`];
    if (info.grant) {
      parts.push(
        info.grant.builtin
          ? "项目内置"
          : info.grant.kind === "ssh"
            ? "SSH"
            : info.grant.online
              ? "在线"
              : "离线",
      );
      if (info.cwd) parts.push(info.cwd);
    }
    if (info.locked) parts.push("已锁定");
    btn.title = parts.join(" · ");
    btn.ariaLabel = btn.title;

    const popover = this.#envPopover;
    if (popover?.matches(":popover-open")) {
      if (isLoadingConversation) popover.hidePopover();
      else this.#renderEnvPopover();
    }
  }

  #renderEnvPopover() {
    if (!this.#session) return;
    const state = this.#session.state;
    const effectiveConversationId = state.pendingConversationId ?? state.activeConversationId;
    const info = this.#getConversationEnvStatus(state, effectiveConversationId);

    const titleEl = this.#optionsEnvTitle;
    const hintEl = this.#optionsEnvHint;
    const optionsEl = this.#optionsEnvList;
    const cwdWrap = this.#optionsEnvCwdWrap;
    const cwdInput = this.#optionsEnvCwdInput;
    const readonlyEl = this.#optionsEnvReadonly;
    if (!optionsEl || !readonlyEl) return;

    if (info.locked) {
      if (titleEl) titleEl.textContent = "执行环境";
      if (hintEl) hintEl.textContent = "已锁定";
      optionsEl.hidden = true;
      if (cwdWrap) cwdWrap.hidden = true;
      readonlyEl.hidden = false;
      readonlyEl.replaceChildren();

      const addRow = (k: string, v: string) => {
        const row = document.createElement("div");
        row.className = "env-ro-row";
        const keySpan = document.createElement("span");
        keySpan.textContent = k;
        const valSpan = document.createElement("span");
        valSpan.className = "env-ro-val";
        valSpan.textContent = v;
        row.appendChild(keySpan);
        row.appendChild(valSpan);
        readonlyEl.appendChild(row);
      };

      if (info.revoked || !info.grant) {
        addRow("状态", "已撤销");
      } else {
        addRow("环境", info.grant.alias);
        addRow(info.grant.builtin ? "运行时" : "机器", info.grant.hostName);
        if (info.grant.os || info.grant.arch) {
          addRow("系统", [info.grant.os, info.grant.arch].filter(Boolean).join(" / "));
        }
        addRow(
          "连接状态",
          info.grant.builtin
            ? "项目内置"
            : info.grant.kind === "ssh"
              ? "SSH（按需连接）"
              : info.grant.online
                ? "在线"
                : "离线",
        );
        addRow(
          info.grant.builtin ? "来源" : "授权人",
          info.grant.builtin ? "项目内置" : info.grant.grantedByName,
        );
        addRow("工作目录", info.cwd || "远端默认目录");
      }

      const note = document.createElement("p");
      note.className = "env-ro-note";
      note.textContent = "如需切换环境，请新建或分叉对话。";
      readonlyEl.appendChild(note);
      return;
    }

    if (titleEl) titleEl.textContent = "选择执行环境";
    if (hintEl) hintEl.textContent = "发送首条消息后锁定";
    readonlyEl.hidden = true;
    optionsEl.hidden = false;

    const fragment = document.createDocumentFragment();
    const makeOption = (
      grantId: string,
      name: string,
      meta: string,
      dotStatus: "online" | "offline",
      selected: boolean,
    ) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "env-option-btn";
      btn.dataset.action = "select-env-grant";
      btn.dataset.grantId = grantId;
      btn.setAttribute("aria-pressed", String(selected));

      const main = document.createElement("span");
      main.className = "env-option-main";

      const nameRow = document.createElement("span");
      nameRow.className = "env-option-name";
      const dotSpan = document.createElement("span");
      dotSpan.className = "env-dot";
      dotSpan.dataset.status = dotStatus;
      dotSpan.setAttribute("aria-hidden", "true");
      nameRow.appendChild(dotSpan);
      nameRow.appendChild(document.createTextNode(name));

      const metaSpan = document.createElement("span");
      metaSpan.className = "env-option-meta";
      metaSpan.textContent = meta;

      main.appendChild(nameRow);
      main.appendChild(metaSpan);
      btn.appendChild(main);
      return btn;
    };

    for (const grant of info.grants) {
      const metaParts = grant.builtin
        ? ["项目内置", grant.hostName, ...(grant.defaultCwd ? [grant.defaultCwd] : [])]
        : [
            grant.kind === "ssh" ? "SSH" : grant.online ? "在线" : "离线",
            `授权人：${grant.grantedByName}`,
            ...(grant.defaultCwd ? [grant.defaultCwd] : []),
          ];
      fragment.appendChild(
        makeOption(
          grant.id,
          grant.alias,
          metaParts.join(" · "),
          grant.online ? "online" : "offline",
          info.grantId === grant.id,
        ),
      );
    }

    optionsEl.replaceChildren(fragment);

    if (cwdWrap && cwdInput) {
      const hasSelectedEnv = info.grant !== undefined;
      cwdWrap.hidden = !hasSelectedEnv;
      if (hasSelectedEnv) {
        cwdInput.placeholder = info.grant?.defaultCwd || "留空使用远端默认目录";
        if (document.activeElement !== cwdInput) {
          cwdInput.value = info.rawCwd;
        }
      }
    }
  }

  #applyEnvSelection(grantId: string) {
    if (!this.#session) return;
    const state = this.#session.state;
    const activeId = state.activeConversationId;
    if (activeId === null) {
      this.#draftEnvGrantId = grantId;
      this.#draftEnvCwd = undefined;
      this.#renderSession();
      return;
    }
    this.#session.setConversationEnv(grantId, null);
  }

  #isOAuthProvider(providerId: string): boolean {
    if (!providerId || !this.#projectDetail) return false;
    const cred = this.#projectDetail.credentials.find((item) => item.provider === providerId);
    return cred?.authType === "oauth";
  }

  #renderCompaction(
    key: string,
    detailsEl: HTMLDetailsElement,
    compaction: CompactionView | undefined,
  ) {
    const previewEl = detailsEl.querySelector<HTMLElement>("[data-compaction-preview]");
    const contentEl = detailsEl.querySelector<HTMLElement>("[data-compaction-content]");

    if (!compaction) {
      detailsEl.hidden = true;
      detailsEl.open = false;
      const oldRenderer = this.#compactionRenderers.get(key);
      if (oldRenderer) {
        oldRenderer.destroy();
        this.#compactionRenderers.delete(key);
      }
      if (contentEl && contentEl.childElementCount > 0) {
        contentEl.replaceChildren();
      }
      return;
    }

    detailsEl.hidden = false;
    if (previewEl) {
      const preview = compaction.preview ?? "";
      if (previewEl.textContent !== preview) {
        previewEl.textContent = preview;
      }
      previewEl.hidden = preview.length === 0;
    }
    if (contentEl) {
      let renderer = this.#compactionRenderers.get(key);
      if (!renderer) {
        renderer = new MarkdownStreamRenderer(contentEl);
        this.#compactionRenderers.set(key, renderer);
      }
      renderer.update(compaction.summary, { streaming: false });
    }
  }

  #syncUsageControl(
    state: SessionSnapshotState,
    effectiveConversationId: number | null,
    isLoadingConversation: boolean,
    activeModel: { readonly provider: string; readonly modelId: string } | undefined,
    canCompactModel: boolean,
  ) {
    const trigger = this.#usageTrigger;
    if (!trigger) return;

    if (effectiveConversationId === null || isLoadingConversation || state.view === null) {
      trigger.hidden = true;
      this.#lastUsageKey = null;
      this.#cachedContextUsage = null;
      this.#cachedConversationUsage = null;
      this.#cachedCanCompactModel = false;
      this.#compactRequestPending = false;
      if (this.#usagePopover?.matches(":popover-open")) {
        this.#usagePopover.hidePopover();
      }
      return;
    }

    const contextWindow =
      activeModel === undefined
        ? undefined
        : findCatalogModel(this.#providers, activeModel.provider, activeModel.modelId)?.model
            .contextWindow;
    const usageDoc = getUsageState(state.view);
    const live = getLiveState(state.view);
    const compacting = (live?.compactions?.length ?? 0) > 0;
    const compactionFailure = live?.compactionFailure?.error;

    if (compacting || compactionFailure !== undefined) {
      this.#compactRequestPending = false;
    }
    const compactPending = this.#compactRequestPending;

    const unchanged =
      this.#lastUsageKey !== null &&
      this.#lastUsageKey.conversationId === effectiveConversationId &&
      this.#lastUsageKey.entries === state.items &&
      this.#lastUsageKey.usageDoc === usageDoc &&
      this.#lastUsageKey.compacting === compacting &&
      this.#lastUsageKey.compactionFailure === compactionFailure &&
      this.#lastUsageKey.compactPending === compactPending &&
      this.#lastUsageKey.canCompactModel === canCompactModel &&
      this.#lastUsageKey.contextWindow === contextWindow;

    if (unchanged) {
      return;
    }

    this.#lastUsageKey = {
      conversationId: effectiveConversationId,
      entries: state.items,
      usageDoc,
      compacting,
      compactionFailure,
      compactPending,
      canCompactModel,
      contextWindow,
    };

    const contextUsage = deriveContextUsage(state, contextWindow);
    const conversationUsage = deriveConversationUsage(state.view);
    this.#cachedContextUsage = contextUsage;
    this.#cachedConversationUsage = conversationUsage;
    this.#cachedCanCompactModel = canCompactModel;

    const shouldShow =
      contextUsage.tokens > 0 || conversationUsage.hasUsage || contextUsage.compacting;
    trigger.hidden = !shouldShow;

    if (!shouldShow) {
      if (this.#usagePopover?.matches(":popover-open")) {
        this.#usagePopover.hidePopover();
      }
      return;
    }

    const level = usageWarningLevel(contextUsage.ratio);
    trigger.dataset.level = level;
    trigger.dataset.compacting = String(contextUsage.compacting);

    const ringEl = this.#usageRing;
    if (ringEl) {
      const pct =
        contextUsage.ratio !== undefined
          ? `${Math.min(100, Math.max(0, contextUsage.ratio * 100)).toFixed(1)}%`
          : "0%";
      ringEl.style.setProperty("--usage-pct", pct);
    }

    const pctEl = this.#usageTriggerPct;
    const detailEl = this.#usageTriggerDetail;
    let label = "Token 用量";

    if (contextUsage.compacting) {
      if (pctEl) pctEl.textContent = "压缩中";
      if (detailEl) {
        detailEl.textContent = "";
        detailEl.hidden = true;
      }
      label = "正在压缩上下文，点击查看用量明细";
    } else if (
      contextUsage.tokens > 0 &&
      contextUsage.contextWindow !== undefined &&
      contextUsage.ratio !== undefined
    ) {
      const pctText = formatUsagePercent(contextUsage.ratio);
      const tokenRatioText = `${formatCompactTokens(contextUsage.tokens)} / ${formatContextWindow(contextUsage.contextWindow)}`;
      if (pctEl) pctEl.textContent = pctText;
      if (detailEl) {
        detailEl.textContent = `· ${tokenRatioText}`;
        detailEl.hidden = false;
      }
      label = `上下文 ${tokenRatioText} (${pctText})，点击查看用量明细`;
    } else if (contextUsage.tokens > 0) {
      const tokensText = formatCompactTokens(contextUsage.tokens);
      if (pctEl) pctEl.textContent = tokensText;
      if (detailEl) {
        detailEl.textContent = "";
        detailEl.hidden = true;
      }
      label = `上下文 ${tokensText} tokens，点击查看用量明细`;
    } else {
      const totalText = formatCompactTokens(conversationUsage.totals.totalTokens);
      if (pctEl) pctEl.textContent = totalText;
      if (detailEl) {
        detailEl.textContent = "";
        detailEl.hidden = true;
      }
      label = `本对话累计 ${totalText} tokens，点击查看用量明细`;
    }

    trigger.setAttribute("aria-label", label);
    trigger.title = label;

    if (this.#usagePopover?.matches(":popover-open")) {
      this.#renderUsagePopover();
    }
  }

  #renderUsagePopover() {
    const contextUsage = this.#cachedContextUsage;
    const conversationUsage = this.#cachedConversationUsage;
    if (contextUsage === null || conversationUsage === null) return;

    const contextValEl = this.#usageContextVal;
    const barEl = this.#usageBar;
    const barFillEl = this.#usageBarFill;
    const contextNoteEl = this.#usageContextNote;

    if (
      contextUsage.tokens > 0 &&
      contextUsage.contextWindow !== undefined &&
      contextUsage.ratio !== undefined
    ) {
      if (contextValEl) {
        contextValEl.textContent = `${formatCompactTokens(contextUsage.tokens)} / ${formatContextWindow(contextUsage.contextWindow)} (${formatUsagePercent(contextUsage.ratio)})`;
      }
      if (barEl && barFillEl) {
        barEl.hidden = false;
        barEl.dataset.level = usageWarningLevel(contextUsage.ratio);
        barFillEl.style.inlineSize = `${Math.min(100, Math.max(0, contextUsage.ratio * 100)).toFixed(1)}%`;
      }
    } else if (contextUsage.tokens > 0) {
      if (contextValEl) {
        contextValEl.textContent = `${formatCompactTokens(contextUsage.tokens)} tokens`;
      }
      if (barEl) barEl.hidden = true;
    } else {
      if (contextValEl) contextValEl.textContent = "待测量";
      if (barEl) barEl.hidden = true;
    }

    if (contextNoteEl) {
      if (contextUsage.compacting || this.#compactRequestPending) {
        contextNoteEl.textContent = "正在压缩上下文…";
        delete contextNoteEl.dataset.error;
        contextNoteEl.hidden = false;
      } else if (contextUsage.compactionFailure !== undefined) {
        contextNoteEl.textContent = `压缩失败：${contextUsage.compactionFailure}`;
        contextNoteEl.dataset.error = "true";
        contextNoteEl.hidden = false;
      } else if (contextUsage.compacted) {
        contextNoteEl.textContent = "包含压缩摘要。";
        delete contextNoteEl.dataset.error;
        contextNoteEl.hidden = false;
      } else {
        delete contextNoteEl.dataset.error;
        contextNoteEl.hidden = true;
      }
    }

    const compactBtn = this.#usageCompactBtn;
    if (compactBtn) {
      const isCompacting = contextUsage.compacting || this.#compactRequestPending;
      const enoughTokens = contextUsage.tokens > COMPACTION_KEEP_RECENT_TOKENS;
      const canCompact = !isCompacting && this.#cachedCanCompactModel && enoughTokens;
      compactBtn.disabled = !canCompact;
      compactBtn.textContent = isCompacting ? "压缩中…" : "压缩上下文";
      compactBtn.title = isCompacting
        ? "正在压缩上下文"
        : !this.#cachedCanCompactModel
          ? "请先选择可用模型"
          : !enoughTokens
            ? "当前上下文不足 20K tokens，暂无需压缩"
            : "压缩早期上下文";
    }

    const totalsSection = this.#usageTotalsSection;
    const totalValEl = this.#usageTotalVal;
    const statsEl = this.#usageStats;
    const forkNoteEl = this.#usageForkNote;

    if (totalsSection) {
      totalsSection.hidden = !conversationUsage.hasUsage;
    }
    if (conversationUsage.hasUsage && statsEl) {
      const { totals, cacheHitRate, models } = conversationUsage;
      if (totalValEl) {
        totalValEl.textContent = `${formatCompactTokens(totals.totalTokens)} tokens`;
      }

      const fragment = document.createDocumentFragment();
      const addStat = (label: string, value: string, sub?: string) => {
        const dt = document.createElement("dt");
        dt.textContent = label;
        const dd = document.createElement("dd");
        dd.appendChild(document.createTextNode(value));
        if (sub) {
          const subSpan = document.createElement("span");
          subSpan.className = "usage-sub";
          subSpan.textContent = sub;
          dd.appendChild(subSpan);
        }
        fragment.appendChild(dt);
        fragment.appendChild(dd);
      };

      const totalInput = totals.input + totals.cacheRead + totals.cacheWrite;
      const cacheSub =
        cacheHitRate !== undefined ? ` · 缓存命中 ${Math.round(cacheHitRate * 100)}%` : undefined;
      addStat("输入", formatCompactTokens(totalInput), cacheSub);

      const reasoningSub =
        totals.reasoning > 0 ? ` · 思考 ${formatCompactTokens(totals.reasoning)}` : undefined;
      addStat("输出", formatCompactTokens(totals.output), reasoningSub);

      if (totals.cacheWrite > 0) {
        addStat("缓存写入", formatCompactTokens(totals.cacheWrite));
      }

      if (totals.costTotal > 0) {
        const allOAuth =
          models.length > 0 && models.every((row) => this.#isOAuthProvider(row.provider));
        const costLabel = totals.allProviderCost ? "费用" : "估算费用";
        const costSub = !totals.allProviderCost && allOAuth ? " · 套餐" : undefined;
        addStat(costLabel, formatUsageCost(totals.costTotal, totals.allProviderCost), costSub);
      }

      statsEl.replaceChildren(fragment);

      if (forkNoteEl && this.#session) {
        const activeId = this.#session.state.activeConversationId;
        const activeConv =
          activeId === null
            ? undefined
            : this.#session.state.conversations.find((item) => item.id === activeId);
        forkNoteEl.hidden = activeConv?.parent === undefined;
      }
    }

    const modelsSection = this.#usageModelsSection;
    const modelListEl = this.#usageModelList;
    if (modelsSection && modelListEl) {
      const showModels = conversationUsage.models.length > 1;
      modelsSection.hidden = !showModels;
      if (showModels) {
        const fragment = document.createDocumentFragment();
        for (const row of conversationUsage.models) {
          const li = document.createElement("li");
          li.className = "usage-model-item";

          const catalog = row.provider
            ? findCatalogModel(this.#providers, row.provider, row.modelId)
            : null;
          const nameSpan = document.createElement("span");
          nameSpan.className = "usage-model-name";
          const displayName = catalog?.model.name ?? row.modelId;
          nameSpan.textContent = displayName;
          nameSpan.title = row.key;

          const valSpan = document.createElement("span");
          valSpan.className = "usage-model-val";
          const parts = [formatCompactTokens(row.totalTokens)];
          if (row.costTotal > 0) {
            parts.push(formatUsageCost(row.costTotal, row.allProviderCost));
          }
          valSpan.textContent = parts.join(" · ");

          li.appendChild(nameSpan);
          li.appendChild(valSpan);
          fragment.appendChild(li);
        }
        modelListEl.replaceChildren(fragment);
      }
    }
  }

  #onEnvCwdCommit() {
    if (!this.#session || !this.#optionsEnvCwdInput) return;
    const raw = this.#optionsEnvCwdInput.value.trim();
    const state = this.#session.state;
    const activeId = state.activeConversationId;
    if (activeId === null) {
      this.#draftEnvCwd = raw.length > 0 ? raw : undefined;
      this.#renderSession();
      return;
    }
    const info = this.#getConversationEnvStatus(state, activeId);
    if (info.locked || info.revoked) return;
    this.#session.setConversationEnv(info.grantId, raw.length > 0 ? raw : null);
  }
}

if (!customElements.get("project-chat")) {
  customElements.define("project-chat", ProjectChat);
}
