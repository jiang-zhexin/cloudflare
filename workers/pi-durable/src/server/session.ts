import { posix, win32 } from "node:path";

import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import { OutputBuffer } from "@earendil-works/chord/output";
import type {
  FetchFunction,
  ImageContent,
  ModelThinkingLevel,
  TextContent,
} from "@earendil-works/pi-ai";
import { clampThinkingLevel, type MutableModels } from "@earendil-works/pi-ai/models";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { RemoteCodemodeSandbox } from "@earendil-works/pi-codemode/portable";
import {
  AgentDoc,
  type AgentState,
  configure,
  type ContextView,
  createRegistry,
  type Conversation,
  type ConversationId,
  type ConversationRecord,
  type ConversationView,
  type ConversationWindow,
  type Cursor,
  DEFAULT_COMPACTION_POLICY,
  defineDocFamily,
  type EntryId,
  type EntryRecord,
  Harness,
  InboxDoc,
  type JsonObject,
  LiveDoc,
  type ModelRef,
  type Registry,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type Tx,
  type UserInput,
  type Wake,
  type WatchHandle,
} from "@earendil-works/pi-durable";
import type { FileSearch } from "@earendil-works/pi-durable/env";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { DurableObject } from "cloudflare:workers";

import {
  isBuiltinToolExposure,
  isBuiltinToolId,
  type BuiltinToolConfig,
  type BuiltinToolId,
} from "@/shared/builtin-tools.ts";
import {
  BUILTIN_SANDBOX_DEFAULT_CWD,
  BUILTIN_SANDBOX_ENV_ID,
  DEFAULT_INITIAL_WINDOW_ENTRIES,
  InvalidClientCommand,
  isScopedModelType,
  isThinkingLevel,
  MAX_CLIENT_FRAME_CHARACTERS,
  MAX_ENV_UPLOAD_BYTES,
  MAX_WINDOW_ENTRIES,
  normalizeScopedModelType,
  parseClientCommand,
  USER_BASH_ENTRY_KIND,
  type ActiveUserBashState,
  type ClientCommand,
  type ConversationSummary,
  type ConversationTreeBranch,
  type ConversationTreeSnapshot,
  type FileSearchResultPayload,
  type ProjectEnvGrantSummary,
  type PromptImageInput,
  type ScopedModelRef,
  type ScopedModelType,
  type ServerEvent,
  type ThinkingLevel,
  type UserBashEntryData,
} from "@/shared/protocol.ts";

import getProjectEnvGrant from "../sql/get_project_env_grant.sql";
import listProjectEnvGrants from "../sql/list_project_env_grants.sql";
import {
  buildProjectBuiltinExtensions,
  normalizeBuiltinToolOverrides,
  resolveAllBuiltinToolSettings,
} from "./agent/builtin-tools.ts";
import { createChatHarnessOptions, type ProjectAgentSettings } from "./agent/chat.ts";
import type { LockedEnvPromptContext } from "./agent/remote-context.ts";
import type { createScheduleRuntimeExtension } from "./agent/schedule.ts";
import type { ConversationEnvContextStore } from "./agent/system-prompt.ts";
import {
  collectCascadeDeleteIds,
  resolveTreeTopology,
  summarizeEntriesToTreeNodes,
  type ConversationMetaEntry,
} from "./agent/tree.ts";
import {
  ConversationEnvDoc,
  createBuiltinSandboxSummary,
  isBuiltinSandboxEnvId,
  POWERSHELL_TOOL_EXTENSION_NAME,
  ProjectEnvManager,
  type createProjectPowerShellToolExtension,
} from "./env/client.ts";
import { generateOpaqueToken, timingSafeEqualHex } from "./env/crypto.ts";
import { INTERNAL_ENV_CHANNEL_ID_HEADER } from "./env/relay.ts";
import { buildProjectMcpExtensions, McpClientManager } from "./mcp.ts";
import {
  buildSharedFileStoredName,
  extractEntryImage,
  extractUserInputImage,
  importMediaSecretKey,
  isValidShareFilename,
  mimeTypeForFilename,
  projectConversationView,
  projectEntryRecord,
  projectOps,
  SHARE_DIR_SEGMENTS,
  SHARE_HASH_HEX_LENGTH,
  signEntryImageToken,
  signInboxImageToken,
  signSharedFileToken,
  type ExtractedImageBinary,
} from "./media/core.ts";
import { D1ProjectCredentialStore, D1ProjectModelsStore } from "./providers/credentials.ts";
import {
  createProjectModels,
  createRegisteredProvider,
  createScopedProjectModels,
  isSupportedProviderId,
  serializeProviderCatalogEntry,
  type ProviderCatalogEntry,
} from "./providers/registry.ts";
import { KeyedSerialQueue } from "./serial.ts";

export const INTERNAL_PROJECT_ID_HEADER = "x-pi-project-id";
export const INTERNAL_USER_ID_HEADER = "x-pi-user-id";
export const INTERNAL_USER_NAME_HEADER = "x-pi-user-name";

const PROJECT_ID_STORAGE_KEY = "app:project-id";
const SETTINGS_STORAGE_KEY = "app:settings";
const CONVERSATION_META_STORAGE_KEY = "app:conversation-meta";
const CONVERSATION_ENV_CONTEXT_STORAGE_PREFIX = "app:env-ctx:";
const CODEMODE_MIGRATED_STORAGE_KEY = "app:codemode-migrated-v1";
const MEDIA_SECRET_STORAGE_KEY = "app:media-secret";
const HEARTBEAT_MS = 60_000;
const CODEMODE_TIMEOUT_MS = 60_000;
const CONVERSATION_PAGE_SIZE = 100;
const DYNAMIC_CATALOG_TTL_MS = 15 * 60 * 1000;
const FILE_SEARCH_IDLE_TTL_MS = 45_000;
const FILE_SEARCH_TIMEOUT_MS = 4_000;
const FILE_SEARCH_DEFAULT_LIMIT = 20;
const FILE_SEARCH_DEFER_DIRS = ["node_modules", ".next", "dist", "target", ".venv", "__pycache__"];
const ENV_UPLOAD_CHUNK_BYTES = 512 * 1024;
const SHARED_FILE_STREAM_CHUNK_BYTES = 512 * 1024;
const SHARED_FILE_OPEN_TIMEOUT_MS = 30_000;
const SHARED_FILE_CHUNK_TIMEOUT_MS = 30_000;
const ENV_UPLOAD_TIMEOUT_MS = 5 * 60_000;
const ENV_UPLOAD_MAX_FILENAME_BYTES = 255;
const ENV_UPLOAD_MAX_DEDUP_ATTEMPTS = 1_000;
const WINDOWS_RESERVED_FILENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const UTF8_ENCODER = new TextEncoder();
const USER_BASH_MAX_LINES = 2_000;
const USER_BASH_MAX_BYTES = 50 * 1024;
const USER_BASH_STREAM_INTERVAL_MS = 100;

interface CachedFileSearch {
  readonly key: string;
  readonly search: FileSearch;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface ActiveUserBash {
  readonly conversationId: ConversationId;
  readonly requestId: string;
  readonly command: string;
  readonly excludeFromContext: boolean;
  readonly username: string;
  cwd: string;
  readonly startedAt: number;
  readonly abortController: AbortController;
  readonly buffer: OutputBuffer;
  flushTimer: ReturnType<typeof setTimeout> | null;
  dirty: boolean;
}

function formatUserBashModelText(data: UserBashEntryData): string {
  const lines: string[] = [
    `[${data.username}] ran a shell command in ${data.cwd}:`,
    `$ ${data.command}`,
  ];
  if (data.output.length > 0) {
    lines.push("```", data.output.replace(/\n+$/, ""), "```");
  } else {
    lines.push("(no output)");
  }
  const notes: string[] = [];
  if (data.cancelled) {
    notes.push("Command was aborted by user.");
  } else if (data.error !== undefined) {
    notes.push(`Error: ${data.error}`);
  } else if (data.exitCode !== undefined && data.exitCode !== 0) {
    notes.push(`Command exited with code ${data.exitCode}.`);
  }
  if (data.truncated) {
    notes.push(
      data.fullOutputPath !== undefined
        ? `Output was truncated. Full output: ${data.fullOutputPath}`
        : "Output was truncated.",
    );
  }
  if (notes.length > 0) {
    lines.push(notes.join(" "));
  }
  return lines.join("\n");
}

type ConversationCommandReceipt = {
  command: "prompt.submit" | "conversation.fork" | "bash.exec";
  conversationId: ConversationId;
};

const ConversationCommandReceipts = defineDocFamily<
  {
    receipt?: ConversationCommandReceipt;
  },
  null
>({
  family: true,
  kind: "app.conversation-command-receipt",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => false,
});

type SessionConnectionState = {
  readonly userId: string;
  readonly username: string;
  readonly conversationId?: number;
  readonly lastEntryId?: number;
  readonly watchId?: number;
};

type WSMessage = string | ArrayBuffer;

export interface ProjectSettingsSnapshot {
  readonly defaultModel?: ModelRef;
  readonly defaultThinkingLevel?: ThinkingLevel;
  readonly enabledModels?: readonly ScopedModelRef[];
  readonly builtinTools: Readonly<Record<BuiltinToolId, BuiltinToolConfig>>;
  readonly defaultEnvGrantId: string;
}

export interface ScopedModelRefPatch {
  readonly provider: string;
  readonly modelId: string;
  readonly type?: ScopedModelType | undefined;
}

export interface ProjectSettingsPatch {
  readonly defaultModel?: ModelRef | null | undefined;
  readonly defaultThinkingLevel?: ThinkingLevel | null | undefined;
  readonly enabledModels?: readonly ScopedModelRefPatch[] | null | undefined;
  readonly builtinTools?: Readonly<Record<string, BuiltinToolConfig>> | null | undefined;
  readonly defaultEnvGrantId?: string | undefined;
}

const scopedModelRefKey = (model: ScopedModelRefPatch): string =>
  `${normalizeScopedModelType(model.type)}\0${model.provider}\0${model.modelId}`;

const toStoredScopedModelRef = (model: ScopedModelRefPatch): ScopedModelRef => {
  const type = normalizeScopedModelType(model.type);
  return type === "chat"
    ? { provider: model.provider, modelId: model.modelId }
    : { provider: model.provider, modelId: model.modelId, type };
};

const isModelIncluded = (
  model: ScopedModelRefPatch,
  enabledModels: readonly ScopedModelRef[] | undefined,
): boolean => {
  if (enabledModels === undefined || enabledModels.length === 0) return true;
  const targetKey = scopedModelRefKey(model);
  return enabledModels.some((item) => scopedModelRefKey(item) === targetKey);
};

const json = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, headers === undefined ? { status } : { status, headers });

const reportError = (
  message: string,
  error: unknown,
  details: Readonly<Record<string, unknown>> = {},
): void => {
  console.error(
    JSON.stringify({
      message,
      ...details,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
};

const isSessionConnectionState = (value: unknown): value is SessionConnectionState => {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Record<string, unknown>;
  return (
    typeof state.userId === "string" &&
    state.userId.length > 0 &&
    typeof state.username === "string" &&
    (state.conversationId === undefined ||
      (typeof state.conversationId === "number" &&
        Number.isSafeInteger(state.conversationId) &&
        state.conversationId > 0)) &&
    (state.lastEntryId === undefined ||
      (typeof state.lastEntryId === "number" &&
        Number.isSafeInteger(state.lastEntryId) &&
        state.lastEntryId > 0)) &&
    (state.watchId === undefined ||
      (typeof state.watchId === "number" &&
        Number.isSafeInteger(state.watchId) &&
        state.watchId >= 0))
  );
};

function buildConversationWindow(options?: {
  readonly afterEntryId?: number;
  readonly windowMin?: number;
}): ConversationWindow {
  const min = options?.windowMin ?? DEFAULT_INITIAL_WINDOW_ENTRIES;
  const max = Math.max(MAX_WINDOW_ENTRIES, min * 2);
  if (options?.afterEntryId !== undefined) {
    return {
      from: (options.afterEntryId + 1) as EntryId,
      min,
      max,
    };
  }
  return { min, max };
}

function newestEntryIdFromView(view: ConversationView): number | undefined {
  const last = view.entries.at(-1);
  if (last !== undefined) return last.id;
  return view.before;
}

const connectionState = (socket: WebSocket): SessionConnectionState | null => {
  const attachment: unknown = socket.deserializeAttachment();
  return isSessionConnectionState(attachment) ? attachment : null;
};

const setConnectionState = (socket: WebSocket, state: SessionConnectionState): void => {
  socket.serializeAttachment(state);
};

const isReservedCloseCode = (code: number): boolean =>
  code === 1005 || code === 1006 || code === 1015;

const reciprocateClose = (socket: WebSocket, code: number, reason: string): void => {
  if (isReservedCloseCode(code)) return;
  try {
    socket.close(code, reason);
  } catch {
    // The socket is already closed or no longer reachable.
  }
};

function buildAttributedUserInput(
  username: string,
  text: string,
  images?: readonly PromptImageInput[],
): UserInput {
  const attributedText = `[${username}]\n${text}`;
  if (!images || images.length === 0) {
    return attributedText;
  }
  const textBlock: TextContent = { type: "text", text: attributedText };
  const imageBlocks: ImageContent[] = images.map((img) => ({
    type: "image",
    data: img.data,
    mimeType: img.mimeType,
  }));
  return [textBlock, ...imageBlocks];
}

function hasAgentExtension(extensions: AgentState["extensions"], name: string): boolean {
  if (extensions === undefined) return false;
  if (Array.isArray(extensions)) return extensions.includes(name);
  return extensions.add?.includes(name) === true && extensions.remove?.includes(name) !== true;
}

const TREE_ENTRY_SCAN_PAGE = 200;
const MAX_TREE_ENTRIES_PER_BRANCH = 2_000;

export interface UploadEnvFileOptions {
  readonly projectId: string;
  readonly filename: string;
  readonly conversationId?: number;
  readonly envGrantId?: string;
  readonly envCwd?: string | null;
  readonly contentLength?: number;
}

export type UploadEnvFileOutcome =
  | {
      readonly ok: true;
      readonly filename: string;
      readonly path: string;
      readonly size: number;
      readonly renamed: boolean;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 404 | 409 | 413 | 502 | 503;
      readonly error: string;
    };

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(value) <= maxBytes) return value;
  let result = "";
  let bytes = 0;
  for (const ch of value) {
    const chBytes = utf8ByteLength(ch);
    if (bytes + chBytes > maxBytes) break;
    result += ch;
    bytes += chBytes;
  }
  return result;
}

function splitFilenameParts(name: string): { readonly stem: string; readonly ext: string } {
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    return { stem: name.slice(0, dot), ext: name.slice(dot) };
  }
  return { stem: name, ext: "" };
}

function formatUploadFilename(stem: string, ext: string, suffix?: string): string {
  const suffixText = suffix === undefined ? "" : ` (${suffix})`;
  const tailBytes = utf8ByteLength(suffixText) + utf8ByteLength(ext);
  const maxStemBytes = Math.max(1, ENV_UPLOAD_MAX_FILENAME_BYTES - tailBytes);
  const clampedStem = truncateUtf8(stem, maxStemBytes) || "file";
  if (utf8ByteLength(clampedStem) + tailBytes <= ENV_UPLOAD_MAX_FILENAME_BYTES) {
    return `${clampedStem}${suffixText}${ext}`;
  }
  const maxExtBytes = Math.max(
    0,
    ENV_UPLOAD_MAX_FILENAME_BYTES - utf8ByteLength(clampedStem) - utf8ByteLength(suffixText),
  );
  return `${clampedStem}${suffixText}${truncateUtf8(ext, maxExtBytes)}`;
}

function sanitizeUploadFilename(raw: string, isWindows: boolean): string | null {
  const stripped = raw.replace(/\p{Cc}/gu, "").trim();
  if (!stripped || stripped === "." || stripped === ".." || /[\\/]/.test(stripped)) {
    return null;
  }
  let name = stripped;
  if (isWindows) {
    name = name.replace(/[<>:"|?*]/g, "_").replace(/[. ]+$/, "");
    if (!name || name === "." || name === "..") {
      return null;
    }
    const { stem, ext } = splitFilenameParts(name);
    if (WINDOWS_RESERVED_FILENAME_RE.test(stem)) {
      name = `_${stem}${ext}`;
    }
  }
  const { stem, ext } = splitFilenameParts(name);
  return formatUploadFilename(stem, ext);
}

interface PendingCleanFetch {
  readonly input: Parameters<FetchFunction>[0];
  readonly init: Parameters<FetchFunction>[1];
  readonly signal: AbortSignal | undefined;
  readonly resolve: (response: Promise<Response>) => void;
  readonly reject: (reason?: unknown) => void;
  readonly cleanup: () => void;
}

function isCompactionCutCandidate(
  contributions: ContextView["contributions"],
  index: number,
): boolean {
  const first = contributions[index]?.[0];
  if (first?.role === "assistant") return true;
  if (first?.role !== "user") return false;

  let calls = new Set<string>();
  for (let before = index - 1; before >= 0; before -= 1) {
    const assistant = contributions[before]?.findLast((message) => message.role === "assistant");
    if (assistant === undefined || assistant.role !== "assistant") continue;
    calls = new Set(
      assistant.content.flatMap((content) => (content.type === "toolCall" ? [content.id] : [])),
    );
    break;
  }
  if (calls.size === 0) return true;

  for (let after = index; after < contributions.length; after += 1) {
    const group = contributions[after];
    if (group === undefined) continue;
    for (const [position, message] of group.entries()) {
      if (message.role === "assistant" && (after > index || position > 0)) return true;
      if (message.role === "toolResult" && calls.has(message.toolCallId)) return false;
    }
  }
  return true;
}

function hasCompactableRange(view: ContextView, keepRecentTokens: number): boolean {
  const { contributions } = view;
  const start = view.head === undefined ? 0 : 1;
  const candidates: number[] = [];
  for (let index = start; index < contributions.length; index += 1) {
    if (isCompactionCutCandidate(contributions, index)) {
      candidates.push(index);
    }
  }

  let kept = 0;
  let cut: number | undefined;
  for (let index = contributions.length - 1; index >= start; index -= 1) {
    const group = contributions[index];
    if (group !== undefined) {
      for (const message of group) {
        kept += estimateMessageTokens(message);
      }
    }
    if (kept < keepRecentTokens) continue;
    cut = candidates.find((candidate) => candidate >= index) ?? candidates.at(-1);
    break;
  }
  if (cut === undefined) return false;
  for (let index = start; index < cut; index += 1) {
    if ((contributions[index]?.length ?? 0) > 0) return true;
  }
  return false;
}

export class Session extends DurableObject<Env> {
  #harness!: Harness;
  #credentials!: D1ProjectCredentialStore;
  #modelsStore!: D1ProjectModelsStore;
  #models!: MutableModels;
  readonly #dynamicCatalogState = new Map<
    string,
    { readonly credentialId: string; readonly syncedAt: number | null }
  >();
  readonly #providerSyncQueue = new KeyedSerialQueue<string>();
  #sandbox!: RemoteCodemodeSandbox;
  #registry!: Registry;
  #mcpClients!: McpClientManager;
  #envManager!: ProjectEnvManager;
  #powershellToolExtension!: ReturnType<typeof createProjectPowerShellToolExtension>;
  #scheduleRunnerTask!: ReturnType<typeof createScheduleRuntimeExtension>["runnerTask"];
  #mediaKey!: CryptoKey;
  readonly #installedBuiltinExtensions = new Set<string>();
  readonly #installedMcpExtensions = new Set<string>();
  readonly #envContextCache = new Map<number, LockedEnvPromptContext | null>();
  #mcpSyncChain: Promise<void> = Promise.resolve();
  #projectId: string | undefined;
  #settings: ProjectAgentSettings = {};
  #conversationMeta: Record<string, ConversationMetaEntry> = {};
  readonly #pendingCleanFetches: PendingCleanFetch[] = [];
  #needsResume = false;
  readonly #views = new Map<WebSocket, WatchHandle<ConversationView>>();
  readonly #connectionOperations = new KeyedSerialQueue<WebSocket>();
  readonly #envUploadNameQueue = new KeyedSerialQueue<string>();
  readonly #fileSearches = new Map<string, CachedFileSearch>();
  readonly #activeUserBash = new Map<ConversationId, ActiveUserBash>();
  #alarmWrites: Promise<void> = Promise.resolve();

  /**
   * Dispatch outbound AI provider / OAuth fetches from the synchronous head of `alarm()`.
   * In workerd, any inbound browser event (WebSocket message/close, fetch, RPC) replaces
   * the DO's active `IoContext` with that eyeball request's geo context; routing each
   * outbound fetch through a fresh alarm tick ensures `globalThis.fetch` always executes
   * inside a non-eyeball alarm context before any `await`.
   */
  readonly #cleanFetch: FetchFunction = ((
    input: Parameters<FetchFunction>[0],
    init?: Parameters<FetchFunction>[1],
  ): Promise<Response> => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ?? new DOMException("The operation was aborted.", "AbortError"),
      );
    }

    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => {
        const index = this.#pendingCleanFetches.indexOf(entry);
        if (index !== -1) {
          this.#pendingCleanFetches.splice(index, 1);
        }
        reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      };

      const entry: PendingCleanFetch = {
        input,
        init,
        signal,
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pendingCleanFetches.push(entry);

      const wake: Wake = this.#harness ? this.#harness.wake() : { active: false };
      void this.#arm(wake).catch((error) => {
        const index = this.#pendingCleanFetches.indexOf(entry);
        if (index !== -1) {
          this.#pendingCleanFetches.splice(index, 1);
          entry.cleanup();
          reject(error);
        }
      });
    });
  }) as FetchFunction;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(() => this.#initialize());
  }

  async #initialize(): Promise<void> {
    const fallback = Date.now() + HEARTBEAT_MS;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > fallback) {
      await this.ctx.storage.setAlarm(fallback);
    }

    const [projectId, settings, conversationMeta, storedMediaSecret] = await Promise.all([
      this.ctx.storage.get<string>(PROJECT_ID_STORAGE_KEY),
      this.ctx.storage.get<ProjectAgentSettings>(SETTINGS_STORAGE_KEY),
      this.ctx.storage.get<Record<string, ConversationMetaEntry>>(CONVERSATION_META_STORAGE_KEY),
      this.ctx.storage.get<string>(MEDIA_SECRET_STORAGE_KEY),
    ]);
    let mediaSecret = storedMediaSecret;
    if (typeof mediaSecret !== "string" || mediaSecret.length < 32) {
      mediaSecret = generateOpaqueToken(32);
      await this.ctx.storage.put(MEDIA_SECRET_STORAGE_KEY, mediaSecret);
    }
    this.#mediaKey = await importMediaSecretKey(mediaSecret);
    this.#projectId = projectId;
    this.#conversationMeta = conversationMeta ?? {};

    this.#credentials = new D1ProjectCredentialStore(this.env.DB, () => this.#projectId);
    this.#modelsStore = new D1ProjectModelsStore(this.env.DB, () => this.#projectId);
    this.#models = createProjectModels(this.#credentials, {
      modelsStore: this.#modelsStore,
      fetchImpl: this.#cleanFetch,
    });
    if (this.#projectId !== undefined) {
      await this.#restoreDynamicCatalogsFromCache();
    }

    let settingsChanged = false;
    let cleanedEnabledModels = settings?.enabledModels;
    if (cleanedEnabledModels !== undefined) {
      const seen = new Set<string>();
      const valid: ScopedModelRef[] = [];
      for (const item of cleanedEnabledModels) {
        if (!this.#isValidModel(item)) {
          settingsChanged = true;
          continue;
        }
        const key = scopedModelRefKey(item);
        if (seen.has(key)) {
          settingsChanged = true;
          continue;
        }
        seen.add(key);
        const stored = toStoredScopedModelRef(item);
        if (stored.type !== item.type) {
          settingsChanged = true;
        }
        valid.push(stored);
      }
      if (valid.length === 0) {
        cleanedEnabledModels = undefined;
        settingsChanged = true;
      } else {
        cleanedEnabledModels = valid;
      }
    }

    let cleanedDefaultModel = settings?.defaultModel;
    if (
      cleanedDefaultModel !== undefined &&
      (!this.#isValidModel(cleanedDefaultModel) ||
        !isModelIncluded(cleanedDefaultModel, cleanedEnabledModels))
    ) {
      cleanedDefaultModel = undefined;
      settingsChanged = true;
    }

    const cleanedBuiltinTools = normalizeBuiltinToolOverrides(settings?.builtinTools);
    if (
      JSON.stringify(cleanedBuiltinTools ?? null) !== JSON.stringify(settings?.builtinTools ?? null)
    ) {
      settingsChanged = true;
    }

    let cleanedDefaultThinkingLevel = settings?.defaultThinkingLevel;
    if (cleanedDefaultThinkingLevel !== undefined) {
      if (!isThinkingLevel(cleanedDefaultThinkingLevel) || cleanedDefaultThinkingLevel === "off") {
        cleanedDefaultThinkingLevel = undefined;
        settingsChanged = true;
      }
    }

    if (
      settings !== undefined &&
      "systemPrompt" in (settings as Readonly<Record<string, unknown>>)
    ) {
      settingsChanged = true;
    }

    let cleanedDefaultEnvGrantId = settings?.defaultEnvGrantId;
    if (
      cleanedDefaultEnvGrantId !== undefined &&
      (cleanedDefaultEnvGrantId === "none" ||
        cleanedDefaultEnvGrantId.trim().length === 0 ||
        isBuiltinSandboxEnvId(cleanedDefaultEnvGrantId))
    ) {
      cleanedDefaultEnvGrantId = undefined;
      settingsChanged = true;
    }

    const normalizedSettings: ProjectAgentSettings = {
      ...(cleanedDefaultModel === undefined ? {} : { defaultModel: cleanedDefaultModel }),
      ...(cleanedDefaultThinkingLevel === undefined
        ? {}
        : { defaultThinkingLevel: cleanedDefaultThinkingLevel }),
      ...(cleanedEnabledModels === undefined ? {} : { enabledModels: cleanedEnabledModels }),
      ...(cleanedBuiltinTools === undefined ? {} : { builtinTools: cleanedBuiltinTools }),
      ...(cleanedDefaultEnvGrantId === undefined
        ? {}
        : { defaultEnvGrantId: cleanedDefaultEnvGrantId }),
    };
    if (settingsChanged) {
      await this.ctx.storage.put(SETTINGS_STORAGE_KEY, normalizedSettings);
    }
    this.#settings = normalizedSettings;
    this.#registry = createRegistry();
    this.#mcpClients = new McpClientManager(this.env);
    this.#envManager = new ProjectEnvManager(this.env, () => this.#projectId);
    const sandbox = new RemoteCodemodeSandbox({
      timeoutMs: CODEMODE_TIMEOUT_MS,
      remote: () => this.env.CODEMODE_SANDBOX.getByName(crypto.randomUUID()),
    });
    this.#sandbox = sandbox;

    const storage = await openDurableObjectSqliteStorage(this.ctx.storage);
    let harness: Harness;
    try {
      const envContextStore: ConversationEnvContextStore = {
        get: (conversationId) => this.#getLockedEnvContext(conversationId),
        set: (conversationId, snapshot) => this.#setLockedEnvContext(conversationId, snapshot),
      };
      const scopedModels = createScopedProjectModels(this.#models, (type, provider, modelId) =>
        isModelIncluded({ provider, modelId, type }, this.#settings.enabledModels),
      );
      const { harnessOptions, powershellToolExtension, scheduleRunnerTask } =
        createChatHarnessOptions({
          models: scopedModels,
          sandbox,
          registry: this.#registry,
          getSettings: () => this.#settings,
          resolveEnv: (target, context) => this.#envManager.resolveEnvForTarget(target, context),
          getEnvMeta: (env) => this.#envManager.getResolvedEnvMeta(env),
          envContextStore,
          getMediaContext: () => ({
            projectId: this.#projectId,
            mediaKey: this.#mediaKey,
          }),
        });
      this.#powershellToolExtension = powershellToolExtension;
      this.#scheduleRunnerTask = scheduleRunnerTask;
      this.#syncBuiltinExtensions();
      await this.#syncMcpExtensions();
      harness = await Harness.open(
        storage,
        {
          ...harnessOptions,
          onReport: ({ error, ...report }) =>
            reportError("Harness reported a failure", error, report),
          onWake: (wake) => void this.#arm(wake).catch(() => this.ctx.abort("Alarm write failed")),
        },
        BACKGROUND_CONTEXT,
      );
    } catch (error) {
      await sandbox.close().catch(() => undefined);
      this.#envManager.closeAll();
      throw error;
    }

    void harness.closed.then((end) => {
      void sandbox.close().catch(() => undefined);
      void this.#mcpClients.close().catch(() => undefined);
      this.#envManager.closeAll();
      if (end.kind === "failed") this.ctx.abort("Harness failed");
    });

    try {
      this.#harness = harness;
      await this.#enableCodemodeOnExistingConversations();
      const wake = harness.wake();
      // Defer harness resumption to alarm() so hibernated WebSocket views are restored
      // before resumed work emits updates, while idle wake-ups skip restoring views.
      this.#needsResume = wake.active || (wake.at !== undefined && wake.at <= Date.now());
      await this.#arm(wake);
    } catch (error) {
      await harness.close(BACKGROUND_CONTEXT);
      await sandbox.close().catch(() => undefined);
      throw error;
    }
  }

  async #enableCodemodeOnExistingConversations(): Promise<void> {
    const migrated = await this.ctx.storage.get<boolean>(CODEMODE_MIGRATED_STORAGE_KEY);
    if (migrated) return;

    await this.#harness.commit(async (tx) => {
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
        for (const item of page.items) {
          const agent = await tx.doc(AgentDoc, item.id);
          if (Array.isArray(agent.tools) && agent.tools.length === 0) {
            await configure(tx, item.id, { tools: null });
          }
        }
        cursor = page.next;
      } while (cursor !== undefined);
    }, BACKGROUND_CONTEXT);

    await this.ctx.storage.put(CODEMODE_MIGRATED_STORAGE_KEY, true);
  }

  async #ensureProjectId(projectId: string): Promise<void> {
    if (this.#projectId === projectId) return;
    await this.ctx.storage.put(PROJECT_ID_STORAGE_KEY, projectId);
    this.#projectId = projectId;
    await Promise.all([this.#restoreDynamicCatalogsFromCache(), this.#syncMcpExtensions()]);
  }

  async #restoreDynamicCatalogsFromCache(): Promise<void> {
    if (this.#projectId === undefined) return;
    const dynamicIds = this.#models
      .getProviders()
      .filter((provider) => provider.refreshModels !== undefined)
      .map((provider) => provider.id);
    if (dynamicIds.length === 0) return;

    try {
      await this.#models.refresh({ providers: dynamicIds, allowNetwork: false });
      await Promise.all(
        dynamicIds.map(async (providerId) => {
          const meta = await this.#modelsStore.getCacheMeta(providerId);
          if (meta === undefined) {
            this.#dynamicCatalogState.delete(providerId);
          } else {
            this.#dynamicCatalogState.set(providerId, meta);
          }
        }),
      );
    } catch (error) {
      reportError("Failed to restore dynamic provider catalogs from cache", error, {
        projectId: this.#projectId,
      });
    }
  }

  #resetDynamicProviderInMemory(providerId: string): void {
    const fresh = createRegisteredProvider(providerId, this.#cleanFetch);
    if (fresh !== undefined) {
      this.#models.setProvider(fresh);
    }
    this.#dynamicCatalogState.delete(providerId);
  }

  #syncDynamicProvider(
    providerId: string,
    options?: { readonly forceNetwork?: boolean },
  ): Promise<void> {
    return this.#providerSyncQueue.run(providerId, async () => {
      const provider = this.#models.getProvider(providerId);
      if (provider?.refreshModels === undefined) return;

      const meta = await this.#modelsStore.getCacheMeta(providerId);
      if (meta === undefined) {
        this.#resetDynamicProviderInMemory(providerId);
        return;
      }

      const prev = this.#dynamicCatalogState.get(providerId);
      const credentialChanged = prev !== undefined && prev.credentialId !== meta.credentialId;
      const cacheOutOfSync =
        prev === undefined || credentialChanged || prev.syncedAt !== meta.syncedAt;
      const isStale =
        meta.syncedAt === null || Date.now() - meta.syncedAt >= DYNAMIC_CATALOG_TTL_MS;
      const shouldFetchNetwork = options?.forceNetwork === true || isStale;

      if (credentialChanged && meta.syncedAt === null) {
        this.#resetDynamicProviderInMemory(providerId);
      }

      if (shouldFetchNetwork) {
        try {
          const result = await this.#models.refresh({
            providers: [providerId],
            allowNetwork: true,
          });
          for (const [failedProviderId, error] of result.errors) {
            reportError("Dynamic provider catalog refresh failed", error, {
              projectId: this.#projectId,
              providerId: failedProviderId,
            });
          }
        } catch (error) {
          reportError("Dynamic provider catalog refresh threw", error, {
            projectId: this.#projectId,
            providerId,
          });
        }
        const latestMeta = await this.#modelsStore.getCacheMeta(providerId);
        if (latestMeta !== undefined) {
          this.#dynamicCatalogState.set(providerId, latestMeta);
        }
        return;
      }

      if (cacheOutOfSync) {
        try {
          await this.#models.refresh({ providers: [providerId], allowNetwork: false });
          this.#dynamicCatalogState.set(providerId, meta);
        } catch (error) {
          reportError("Failed to reload dynamic provider catalog from cache", error, {
            projectId: this.#projectId,
            providerId,
          });
        }
      }
    });
  }

  #syncBuiltinExtensions(): void {
    const nextExtensions = buildProjectBuiltinExtensions(this.#settings.builtinTools, {
      schedule: {
        sandbox: this.#sandbox,
        runnerTask: this.#scheduleRunnerTask,
      },
    });
    const nextNames = new Set(nextExtensions.map((extension) => extension.name));

    for (const existingName of this.#installedBuiltinExtensions) {
      if (!nextNames.has(existingName)) {
        const installed = this.#registry.snapshot().extension(existingName);
        if (installed !== undefined) {
          this.#registry.uninstall(installed);
        }
        this.#installedBuiltinExtensions.delete(existingName);
      }
    }

    for (const extension of nextExtensions) {
      this.#registry.install(extension);
      this.#installedBuiltinExtensions.add(extension.name);
    }
  }

  #syncMcpExtensions(resetConnections = false): Promise<void> {
    const run = this.#mcpSyncChain.then(async () => {
      if (resetConnections) {
        await this.#mcpClients.close();
      }
      const projectId = this.#projectId;
      const nextExtensions =
        projectId === undefined
          ? []
          : await buildProjectMcpExtensions(this.env.DB, projectId, this.#mcpClients);
      const nextNames = new Set(nextExtensions.map((extension) => extension.name));

      for (const existingName of this.#installedMcpExtensions) {
        if (!nextNames.has(existingName)) {
          const installed = this.#registry.snapshot().extension(existingName);
          if (installed !== undefined) {
            this.#registry.uninstall(installed);
          }
          this.#installedMcpExtensions.delete(existingName);
        }
      }

      for (const extension of nextExtensions) {
        this.#registry.install(extension);
        this.#installedMcpExtensions.add(extension.name);
      }
    });
    this.#mcpSyncChain = run.catch(() => undefined);
    return run;
  }

  // --- Typed DO RPC methods (called by Hono control-plane routes) ---

  async initProject(projectId: string): Promise<void> {
    await this.#ensureProjectId(projectId);
  }

  async getProjectProviders(
    projectId: string,
    options?: { readonly refresh?: boolean },
  ): Promise<readonly ProviderCatalogEntry[]> {
    await this.#ensureProjectId(projectId);
    const bound = await this.#credentials.list();
    const boundIds = [...new Set(bound.map((item) => item.providerId))];
    await Promise.all(
      boundIds.map((providerId) =>
        this.#syncDynamicProvider(
          providerId,
          options?.refresh === true ? { forceNetwork: true } : undefined,
        ),
      ),
    );
    const entries: ProviderCatalogEntry[] = [];
    await Promise.all(
      boundIds.map(async (providerId) => {
        const provider = this.#models.getProvider(providerId);
        if (provider === undefined) return;
        const credential = await this.#credentials.read(providerId);
        entries.push(serializeProviderCatalogEntry(provider, credential));
      }),
    );
    entries.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
    return entries;
  }

  async syncProviderCatalog(projectId: string, providerId: string): Promise<void> {
    await this.#ensureProjectId(projectId);
    await this.#syncDynamicProvider(providerId);
  }

  async resetProviderCatalog(projectId: string, providerId: string): Promise<void> {
    await this.#ensureProjectId(projectId);
    await this.#providerSyncQueue.run(providerId, async () => {
      const provider = this.#models.getProvider(providerId);
      if (provider?.refreshModels === undefined) return;
      this.#resetDynamicProviderInMemory(providerId);
    });
  }

  async syncMcpTools(projectId: string): Promise<void> {
    if (this.#projectId !== projectId) {
      await this.#ensureProjectId(projectId);
      return;
    }
    await this.#syncMcpExtensions(true);
  }

  rejectEnvChannel(connectionId: string, code: number | null): void {
    this.#envManager.rejectPendingChannel(connectionId, code);
  }

  async syncEnvGrants(projectId: string, closedHostIds?: readonly string[]): Promise<void> {
    await this.#ensureProjectId(projectId);
    if (closedHostIds !== undefined) {
      for (const hostId of closedHostIds) {
        this.#envManager.closeHost(hostId);
      }
    }
    if (
      this.#settings.defaultEnvGrantId !== undefined &&
      !isBuiltinSandboxEnvId(this.#settings.defaultEnvGrantId)
    ) {
      const existing = await getProjectEnvGrant.run(this.env.DB, {
        id: this.#settings.defaultEnvGrantId,
        project_id: projectId,
      });
      if (existing === null) {
        const nextSettings: ProjectAgentSettings = {
          ...(this.#settings.defaultModel === undefined
            ? {}
            : { defaultModel: this.#settings.defaultModel }),
          ...(this.#settings.defaultThinkingLevel === undefined
            ? {}
            : { defaultThinkingLevel: this.#settings.defaultThinkingLevel }),
          ...(this.#settings.enabledModels === undefined
            ? {}
            : { enabledModels: this.#settings.enabledModels }),
          ...(this.#settings.builtinTools === undefined
            ? {}
            : { builtinTools: this.#settings.builtinTools }),
        };
        await this.ctx.storage.put(SETTINGS_STORAGE_KEY, nextSettings);
        this.#settings = nextSettings;
      }
    }
    await this.#broadcastSessionSnapshot();
  }

  async #getLockedEnvContext(
    conversationId: ConversationId,
  ): Promise<LockedEnvPromptContext | undefined> {
    const id = Number(conversationId);
    const cached = this.#envContextCache.get(id);
    if (cached !== undefined) {
      return cached ?? undefined;
    }
    const stored = await this.ctx.storage.get<LockedEnvPromptContext>(
      `${CONVERSATION_ENV_CONTEXT_STORAGE_PREFIX}${id}`,
    );
    this.#envContextCache.set(id, stored ?? null);
    return stored;
  }

  async #setLockedEnvContext(
    conversationId: ConversationId,
    snapshot: LockedEnvPromptContext,
  ): Promise<void> {
    const id = Number(conversationId);
    await this.ctx.storage.put(`${CONVERSATION_ENV_CONTEXT_STORAGE_PREFIX}${id}`, snapshot);
    this.#envContextCache.set(id, snapshot);
  }

  async #copyLockedEnvContext(sourceId: ConversationId, targetId: ConversationId): Promise<void> {
    const snapshot = await this.#getLockedEnvContext(sourceId);
    if (snapshot !== undefined) {
      await this.#setLockedEnvContext(targetId, snapshot);
    }
  }

  async #deleteLockedEnvContexts(conversationIds: readonly number[]): Promise<void> {
    if (conversationIds.length === 0) return;
    const keys = conversationIds.map((id) => `${CONVERSATION_ENV_CONTEXT_STORAGE_PREFIX}${id}`);
    await this.ctx.storage.delete(keys);
    for (const id of conversationIds) {
      this.#envContextCache.delete(id);
    }
  }

  #resolveEffectiveDefaultEnvGrantId(availableGrantIds?: ReadonlySet<string>): string {
    const stored = this.#settings.defaultEnvGrantId;
    if (stored === undefined || stored === "none" || isBuiltinSandboxEnvId(stored)) {
      return BUILTIN_SANDBOX_ENV_ID;
    }
    if (availableGrantIds === undefined || availableGrantIds.has(stored)) {
      return stored;
    }
    return BUILTIN_SANDBOX_ENV_ID;
  }

  async #resolveRequestedEnvGrant(grantId: string): Promise<{
    readonly id: string;
    readonly defaultCwd: string;
    readonly hasPowerShell: boolean;
  }> {
    if (isBuiltinSandboxEnvId(grantId)) {
      return {
        id: BUILTIN_SANDBOX_ENV_ID,
        defaultCwd: BUILTIN_SANDBOX_DEFAULT_CWD,
        hasPowerShell: false,
      };
    }
    const projectId = this.#projectId;
    if (projectId === undefined) {
      throw new Error("项目未初始化，无法绑定执行环境。");
    }
    const grant = await getProjectEnvGrant.run(this.env.DB, {
      id: grantId,
      project_id: projectId,
    });
    if (grant === null) {
      throw new Error("所选执行环境不存在或已被撤销，请重新选择。");
    }
    const hostOs = await this.#envManager.resolveHostOsForGrant(grant);
    return {
      id: grant.id,
      defaultCwd: grant.default_cwd,
      hasPowerShell: hostOs === "windows",
    };
  }

  async getSettings(projectId?: string): Promise<ProjectSettingsSnapshot> {
    if (projectId !== undefined) await this.#ensureProjectId(projectId);
    return {
      ...(this.#settings.defaultModel === undefined
        ? {}
        : { defaultModel: this.#settings.defaultModel }),
      ...(this.#settings.defaultThinkingLevel === undefined
        ? {}
        : { defaultThinkingLevel: this.#settings.defaultThinkingLevel }),
      ...(this.#settings.enabledModels === undefined
        ? {}
        : { enabledModels: this.#settings.enabledModels }),
      builtinTools: resolveAllBuiltinToolSettings(this.#settings.builtinTools),
      defaultEnvGrantId: this.#resolveEffectiveDefaultEnvGrantId(),
    };
  }

  async updateSettings(
    projectId: string,
    patch: ProjectSettingsPatch,
  ): Promise<ProjectSettingsSnapshot> {
    await this.#ensureProjectId(projectId);

    const dynamicProvidersToSync = new Set<string>();
    if (patch.defaultModel !== undefined && patch.defaultModel !== null) {
      if (this.#models.getProvider(patch.defaultModel.provider)?.refreshModels !== undefined) {
        dynamicProvidersToSync.add(patch.defaultModel.provider);
      }
    }
    if (Array.isArray(patch.enabledModels)) {
      for (const item of patch.enabledModels) {
        if (this.#models.getProvider(item.provider)?.refreshModels !== undefined) {
          dynamicProvidersToSync.add(item.provider);
        }
      }
    }
    if (dynamicProvidersToSync.size > 0) {
      await Promise.all(
        Array.from(dynamicProvidersToSync, (providerId) => this.#syncDynamicProvider(providerId)),
      );
    }

    let nextEnabledModels = this.#settings.enabledModels;
    if (patch.enabledModels !== undefined) {
      if (patch.enabledModels === null) {
        nextEnabledModels = undefined;
      } else {
        const seen = new Set<string>();
        const normalized: ScopedModelRef[] = [];
        for (const item of patch.enabledModels) {
          this.#assertValidModel(item);
          const key = scopedModelRefKey(item);
          if (seen.has(key)) continue;
          seen.add(key);
          normalized.push(toStoredScopedModelRef(item));
        }
        nextEnabledModels = normalized.length === 0 ? undefined : normalized;
      }
    }

    let nextDefaultModel = this.#settings.defaultModel;
    if (patch.defaultModel !== undefined) {
      if (patch.defaultModel === null) {
        nextDefaultModel = undefined;
      } else {
        this.#assertValidModel(patch.defaultModel);
        if (!isModelIncluded(patch.defaultModel, nextEnabledModels)) {
          throw new Error("所选默认模型已在项目可用模型中禁用，请先启用该模型。");
        }
        nextDefaultModel = {
          provider: patch.defaultModel.provider,
          modelId: patch.defaultModel.modelId,
        };
      }
    } else if (
      nextDefaultModel !== undefined &&
      !isModelIncluded(nextDefaultModel, nextEnabledModels)
    ) {
      // Automatically clear defaultModel if it was excluded by the updated enabledModels scope.
      nextDefaultModel = undefined;
    }

    let nextDefaultThinkingLevel = this.#settings.defaultThinkingLevel;
    let defaultThinkingChanged = false;
    if (patch.defaultThinkingLevel !== undefined) {
      if (patch.defaultThinkingLevel === null || patch.defaultThinkingLevel === "off") {
        nextDefaultThinkingLevel = undefined;
      } else {
        if (!isThinkingLevel(patch.defaultThinkingLevel)) {
          throw new Error(`无效的默认思考等级：${String(patch.defaultThinkingLevel)}`);
        }
        nextDefaultThinkingLevel = patch.defaultThinkingLevel;
      }
      defaultThinkingChanged = true;
    }

    let nextBuiltinTools = this.#settings.builtinTools;
    let builtinToolsChanged = false;
    if (patch.builtinTools !== undefined) {
      if (patch.builtinTools === null) {
        nextBuiltinTools = undefined;
      } else {
        const merged: Record<string, BuiltinToolConfig> = {
          ...resolveAllBuiltinToolSettings(this.#settings.builtinTools),
        };
        for (const [toolId, rawConfig] of Object.entries(patch.builtinTools)) {
          if (!isBuiltinToolId(toolId)) {
            throw new Error(`未知的内置工具：${toolId}`);
          }
          if (
            typeof rawConfig.enabled !== "boolean" ||
            !isBuiltinToolExposure(rawConfig.exposure)
          ) {
            throw new Error(`内置工具 ${toolId} 配置无效。`);
          }
          merged[toolId] = {
            enabled: rawConfig.enabled,
            exposure: rawConfig.exposure,
          };
        }
        nextBuiltinTools = normalizeBuiltinToolOverrides(merged);
      }
      builtinToolsChanged = true;
    }

    let nextDefaultEnvGrantId = this.#settings.defaultEnvGrantId;
    let defaultEnvChanged = false;
    if (patch.defaultEnvGrantId !== undefined) {
      const trimmed = patch.defaultEnvGrantId.trim();
      if (trimmed.length === 0 || isBuiltinSandboxEnvId(trimmed)) {
        nextDefaultEnvGrantId = undefined;
      } else {
        const grant = await getProjectEnvGrant.run(this.env.DB, {
          id: trimmed,
          project_id: projectId,
        });
        if (grant === null) {
          throw new Error("所选默认执行环境不存在或未授权给该项目。");
        }
        nextDefaultEnvGrantId = grant.id;
      }
      defaultEnvChanged = true;
    }

    const nextSettings: ProjectAgentSettings = {
      ...(nextDefaultModel === undefined ? {} : { defaultModel: nextDefaultModel }),
      ...(nextDefaultThinkingLevel === undefined
        ? {}
        : { defaultThinkingLevel: nextDefaultThinkingLevel }),
      ...(nextEnabledModels === undefined ? {} : { enabledModels: nextEnabledModels }),
      ...(nextBuiltinTools === undefined ? {} : { builtinTools: nextBuiltinTools }),
      ...(nextDefaultEnvGrantId === undefined ? {} : { defaultEnvGrantId: nextDefaultEnvGrantId }),
    };

    await this.ctx.storage.put(SETTINGS_STORAGE_KEY, nextSettings);
    this.#settings = nextSettings;
    if (builtinToolsChanged) {
      this.#syncBuiltinExtensions();
    }
    if (defaultEnvChanged || defaultThinkingChanged) {
      await this.#broadcastSessionSnapshot();
    }

    // If root conversation already exists with no model configured yet, apply the newly set default model.
    if (nextDefaultModel !== undefined) {
      await this.#ensureViewsRestoredForConversation(ROOT_CONVERSATION_ID);
      await this.#harness.commit(async (tx) => {
        const root = await tx.conversation(ROOT_CONVERSATION_ID);
        if (root === undefined) return;
        const agent = await tx.doc(AgentDoc, root.id);
        if (agent.model === undefined) {
          const clampedThinking = this.#clampThinkingLevelForModel(
            nextDefaultModel,
            agent.thinkingLevel ?? nextDefaultThinkingLevel ?? "off",
          );
          await configure(tx, root.id, {
            model: nextDefaultModel,
            thinkingLevel: clampedThinking,
          });
        }
      }, BACKGROUND_CONTEXT);
    }

    return this.getSettings();
  }

  async getEntryImage(
    entryId: number,
    index: number,
    token: string,
  ): Promise<ExtractedImageBinary | null> {
    if (
      !Number.isSafeInteger(entryId) ||
      entryId <= 0 ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      token.length !== 32
    ) {
      return null;
    }
    const expected = await signEntryImageToken(this.#mediaKey, entryId, index);
    if (!timingSafeEqualHex(token, expected)) {
      return null;
    }
    const entry = await this.#harness.commit(
      (tx) => tx.entry(entryId as EntryId),
      BACKGROUND_CONTEXT,
    );
    if (entry === undefined) return null;
    return extractEntryImage(entry, index);
  }

  async getInboxImage(
    conversationId: number,
    submissionId: number,
    index: number,
    token: string,
  ): Promise<ExtractedImageBinary | null> {
    if (
      !Number.isSafeInteger(conversationId) ||
      conversationId <= 0 ||
      !Number.isSafeInteger(submissionId) ||
      submissionId <= 0 ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      token.length !== 32
    ) {
      return null;
    }
    const expected = await signInboxImageToken(this.#mediaKey, conversationId, submissionId, index);
    if (!timingSafeEqualHex(token, expected)) {
      return null;
    }
    return this.#harness.commit(async (tx) => {
      const inbox = await tx.doc(InboxDoc, conversationId as ConversationId);
      const queued = inbox.items.find((item) => item.id === submissionId);
      if (queued !== undefined && queued.mode !== "write") {
        return extractUserInputImage(queued.content, index);
      }
      const submission = await tx.submission(submissionId as SubmissionId);
      if (
        submission !== undefined &&
        submission.type === "input" &&
        submission.entry !== undefined
      ) {
        const entry = await tx.entry(submission.entry);
        if (entry !== undefined) {
          return extractEntryImage(entry, index);
        }
      }
      return null;
    }, BACKGROUND_CONTEXT);
  }

  async getSharedEnvFile(
    projectId: string,
    grantId: string,
    hash: string,
    token: string,
    filename: string,
    headOnly = false,
  ): Promise<
    | {
        readonly ok: true;
        readonly mimeType: string;
        readonly filename: string;
        readonly size: number;
        readonly body: ReadableStream<Uint8Array> | null;
      }
    | {
        readonly ok: false;
        readonly status: 404 | 503 | 504;
      }
  > {
    if (
      this.#projectId === undefined ||
      this.#projectId !== projectId ||
      hash.length !== SHARE_HASH_HEX_LENGTH ||
      token.length !== 32 ||
      !isValidShareFilename(filename)
    ) {
      return { ok: false, status: 404 };
    }

    const expected = await signSharedFileToken(this.#mediaKey, grantId, hash, filename);
    if (!timingSafeEqualHex(token, expected)) {
      return { ok: false, status: 404 };
    }

    const openContext = withAbortSignal(
      AbortSignal.timeout(SHARED_FILE_OPEN_TIMEOUT_MS),
      BACKGROUND_CONTEXT,
    );
    let resolved;
    try {
      resolved = await this.#envManager.resolveDetailedEnvByGrant(grantId, undefined, openContext);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes("已撤销")) {
        return { ok: false, status: 404 };
      }
      if (message.includes("超时")) {
        return { ok: false, status: 504 };
      }
      return { ok: false, status: 503 };
    }

    const isWindows =
      resolved.remoteInfo.os === "windows" || resolved.remoteInfo.separator === "\\";
    const pathApi = isWindows ? win32 : posix;
    const sharePath = pathApi.join(
      resolved.remoteInfo.home,
      ...SHARE_DIR_SEGMENTS,
      buildSharedFileStoredName(hash, filename),
    );

    const opened = await resolved.env.openBinaryReader(sharePath, { noFollow: true }, openContext);
    if (!opened.ok) {
      if (
        opened.error.code === "not_found" ||
        opened.error.code === "invalid" ||
        opened.error.code === "is_directory" ||
        opened.error.code === "not_directory"
      ) {
        return { ok: false, status: 404 };
      }
      return { ok: false, status: 503 };
    }

    const reader = opened.value;
    let fileSize: number;
    try {
      const infoRes = await reader.info(openContext);
      if (!infoRes.ok || infoRes.value.kind !== "file") {
        await reader.close(BACKGROUND_CONTEXT).catch(() => undefined);
        return { ok: false, status: 404 };
      }
      fileSize = infoRes.value.size;
    } catch {
      await reader.close(BACKGROUND_CONTEXT).catch(() => undefined);
      return { ok: false, status: 503 };
    }

    const mimeType = mimeTypeForFilename(filename);
    if (headOnly) {
      await reader.close(BACKGROUND_CONTEXT).catch(() => undefined);
      return {
        ok: true,
        mimeType,
        filename,
        size: fileSize,
        body: null,
      };
    }

    let offset = 0;
    let closed = false;
    const closeReader = async () => {
      if (closed) return;
      closed = true;
      await reader.close(BACKGROUND_CONTEXT).catch(() => undefined);
    };

    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (offset >= fileSize) {
          await closeReader();
          controller.close();
          return;
        }
        try {
          const chunkContext = withAbortSignal(
            AbortSignal.timeout(SHARED_FILE_CHUNK_TIMEOUT_MS),
            BACKGROUND_CONTEXT,
          );
          const read = await reader.read(offset, SHARED_FILE_STREAM_CHUNK_BYTES, chunkContext);
          if (!read.ok) {
            await closeReader();
            controller.error(new Error(read.error.message || "Failed to read shared file."));
            return;
          }
          if (read.value.byteLength === 0) {
            await closeReader();
            controller.close();
            return;
          }
          offset += read.value.byteLength;
          controller.enqueue(read.value);
          if (offset >= fileSize) {
            await closeReader();
            controller.close();
          }
        } catch (error) {
          await closeReader();
          controller.error(error);
        }
      },
      async cancel() {
        await closeReader();
      },
    });

    return {
      ok: true,
      mimeType,
      filename,
      size: fileSize,
      body,
    };
  }

  async uploadEnvFile(
    options: UploadEnvFileOptions,
    body: ReadableStream<Uint8Array>,
  ): Promise<UploadEnvFileOutcome> {
    await this.#ensureProjectId(options.projectId);

    if (options.contentLength !== undefined && options.contentLength > MAX_ENV_UPLOAD_BYTES) {
      await body.cancel().catch(() => undefined);
      return { ok: false, status: 413, error: "文件大小超过 100 MiB 限制。" };
    }

    let grantId: string;
    let cwd: string | undefined;
    if (options.conversationId !== undefined) {
      const cid = options.conversationId as ConversationId;
      try {
        await this.#requireConversation(cid);
      } catch {
        await body.cancel().catch(() => undefined);
        return { ok: false, status: 404, error: "对话不存在。" };
      }
      const bound = await this.#harness.commit(async (tx) => {
        const [envDoc, agentDoc] = await Promise.all([
          tx.doc(ConversationEnvDoc, cid),
          tx.doc(AgentDoc, cid),
        ]);
        return { grantId: envDoc.grantId ?? BUILTIN_SANDBOX_ENV_ID, cwd: agentDoc.cwd };
      }, BACKGROUND_CONTEXT);
      grantId = bound.grantId;
      cwd = bound.cwd;
    } else {
      grantId = options.envGrantId ?? this.#resolveEffectiveDefaultEnvGrantId();
      cwd = options.envCwd ?? undefined;
    }

    const context = withAbortSignal(AbortSignal.timeout(ENV_UPLOAD_TIMEOUT_MS), BACKGROUND_CONTEXT);
    let resolved;
    try {
      resolved = await this.#envManager.resolveDetailedEnvByGrant(grantId, cwd, context);
    } catch (error) {
      await body.cancel().catch(() => undefined);
      const message = error instanceof Error ? error.message : "无法连接到目标执行环境。";
      const status = message.includes("已撤销") ? 409 : 503;
      return { ok: false, status, error: message };
    }

    const isWindows =
      resolved.remoteInfo.os === "windows" || resolved.remoteInfo.separator === "\\";
    const sanitized = sanitizeUploadFilename(options.filename, isWindows);
    if (sanitized === null) {
      await body.cancel().catch(() => undefined);
      return { ok: false, status: 400, error: "文件名不合法，不能包含路径分隔符或控制字符。" };
    }

    const { stem, ext } = splitFilenameParts(sanitized);
    const queueKey = `${resolved.grantId}\0${resolved.cwd}`;

    let savedFilename: string;
    try {
      savedFilename = await this.#envUploadNameQueue.run(queueKey, async () => {
        for (let attempt = 0; attempt <= ENV_UPLOAD_MAX_DEDUP_ATTEMPTS; attempt += 1) {
          const candidate =
            attempt === 0
              ? formatUploadFilename(stem, ext)
              : attempt < ENV_UPLOAD_MAX_DEDUP_ATTEMPTS
                ? formatUploadFilename(stem, ext, String(attempt))
                : formatUploadFilename(stem, ext, crypto.randomUUID().slice(0, 8));
          const exists = await resolved.env.exists(candidate, context);
          if (!exists.ok) {
            throw new Error(exists.error.message || "无法检查目标目录中的文件。");
          }
          if (!exists.value) {
            const created = await resolved.env.writeFile(candidate, new Uint8Array(0), context);
            if (!created.ok) {
              throw new Error(created.error.message || "无法在执行环境中创建文件。");
            }
            return candidate;
          }
        }
        throw new Error("同名文件数量过多，无法生成唯一文件名。");
      });
    } catch (error) {
      await body.cancel().catch(() => undefined);
      return {
        ok: false,
        status: 502,
        error: error instanceof Error ? error.message : "写入执行环境失败。",
      };
    }

    const cleanupPartial = async () => {
      const cleanupContext = withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT);
      await resolved.env
        .remove(savedFilename, { force: true }, cleanupContext)
        .catch(() => undefined);
    };

    const reader = body.getReader();
    let totalBytes = 0;
    let buffered: Uint8Array[] = [];
    let bufferedBytes = 0;

    const flushBuffered = async () => {
      if (bufferedBytes === 0) return;
      let payload: Uint8Array;
      if (buffered.length === 1 && buffered[0] !== undefined) {
        payload = buffered[0];
      } else {
        payload = new Uint8Array(bufferedBytes);
        let offset = 0;
        for (const part of buffered) {
          payload.set(part, offset);
          offset += part.byteLength;
        }
      }
      buffered = [];
      bufferedBytes = 0;
      const appended = await resolved.env.appendFile(savedFilename, payload, context);
      if (!appended.ok) {
        throw new Error(appended.error.message || "写入文件内容失败。");
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength === 0) continue;

        totalBytes += value.byteLength;
        if (totalBytes > MAX_ENV_UPLOAD_BYTES) {
          await reader.cancel().catch(() => undefined);
          await cleanupPartial();
          return { ok: false, status: 413, error: "文件大小超过 100 MiB 限制。" };
        }

        buffered.push(value);
        bufferedBytes += value.byteLength;
        if (bufferedBytes >= ENV_UPLOAD_CHUNK_BYTES) {
          await flushBuffered();
        }
      }

      if (options.contentLength !== undefined && totalBytes !== options.contentLength) {
        await cleanupPartial();
        return { ok: false, status: 400, error: "文件上传未完整接收，请重试。" };
      }

      await flushBuffered();
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      await cleanupPartial();
      return {
        ok: false,
        status: 502,
        error: error instanceof Error ? error.message : "上传文件到执行环境失败。",
      };
    } finally {
      reader.releaseLock();
    }

    const cachedSearch = this.#fileSearches.get(queueKey);
    if (cachedSearch !== undefined) {
      this.#closeFileSearchEntry(cachedSearch);
    }

    const resolvedPath = await resolved.env.absolutePath(savedFilename, context);
    return {
      ok: true,
      filename: savedFilename,
      path: resolvedPath.ok ? resolvedPath.value : savedFilename,
      size: totalBytes,
      renamed: savedFilename !== options.filename.trim(),
    };
  }

  async kickUser(userId: string): Promise<number> {
    let closed = 0;
    for (const socket of this.#connections()) {
      if (connectionState(socket)?.userId !== userId) continue;
      closed++;
      await this.#stopView(socket);
      try {
        socket.close(4003, "Removed from project");
      } catch {
        // Socket may already be closing.
      }
    }
    return closed;
  }

  async destroy(): Promise<void> {
    this.#needsResume = false;
    this.#rejectPendingCleanFetches(new Error("Project session destroyed"));
    for (const socket of this.#connections()) {
      await this.#stopView(socket);
      try {
        socket.close(4004, "Project deleted");
      } catch {
        // Socket may already be closing.
      }
    }
    for (const active of this.#activeUserBash.values()) {
      if (active.flushTimer !== null) {
        clearTimeout(active.flushTimer);
        active.flushTimer = null;
      }
      active.abortController.abort(new Error("Project session destroyed"));
    }
    this.#activeUserBash.clear();
    this.#closeAllFileSearches();
    this.#envManager.closeAll();
    this.#envContextCache.clear();
    await this.#mcpClients.close();
    await this.#harness.close(BACKGROUND_CONTEXT);
    await this.#sandbox.close().catch(() => undefined);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // --- Cloudflare Durable Object handlers ---

  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
    }

    if (request.headers.has(INTERNAL_ENV_CHANNEL_ID_HEADER)) {
      return this.#envManager.acceptHostChannel(request);
    }

    const projectId = request.headers.get(INTERNAL_PROJECT_ID_HEADER);
    const userId = request.headers.get(INTERNAL_USER_ID_HEADER);
    const username = request.headers.get(INTERNAL_USER_NAME_HEADER);
    if (!projectId || !userId || !username) {
      return json({ error: "Unauthorized" }, 401);
    }

    await this.#ensureProjectId(projectId);

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    setConnectionState(server, { userId, username });

    try {
      await this.#connect(server);
    } catch (error) {
      reportError("Session WebSocket connection failed", error, { userId });
      try {
        server.close(1011, "Session setup failed");
      } catch {
        // Socket may have already closed during setup.
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  override async alarm(): Promise<void> {
    // Synchronously dispatch queued outbound fetches BEFORE any `await` so
    // `globalThis.fetch` always captures this alarm's clean non-eyeball IoContext.
    const hadPendingFetches = this.#flushPendingCleanFetches();
    const wake = this.#harness.wake();
    const wakeDue = wake.at !== undefined && wake.at <= Date.now();
    const hasWork = this.#needsResume || wake.active || wakeDue;
    if (!hasWork) {
      await this.#arm(wake);
      return;
    }
    if (hadPendingFetches && !this.#needsResume && !wakeDue) {
      await this.#arm(wake);
      return;
    }

    await this.#ensureAllViewsRestored();
    this.#needsResume = false;
    await this.#arm({ ...this.#harness.wake(), active: true });
    this.#harness.resume();
    await this.#arm(this.#harness.wake());
  }

  override async webSocketMessage(socket: WebSocket, message: WSMessage): Promise<void> {
    try {
      await this.#connectionOperations.run(socket, () => this.#processMessage(socket, message));
    } catch (error) {
      reportError("Session WebSocket message failed", error);
    }
  }

  override async webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    try {
      await this.#connectionOperations.run(socket, async () => {
        await this.#stopView(socket);
      });
    } catch (error) {
      reportError("Session WebSocket close failed", error);
    } finally {
      reciprocateClose(socket, code, reason);
    }
  }

  override async webSocketError(socket: WebSocket, error: unknown): Promise<void> {
    try {
      await this.#connectionOperations.run(socket, async () => {
        reportError("Session WebSocket failed", error);
        await this.#stopView(socket);
      });
    } catch (handlerError) {
      reportError("Session WebSocket error cleanup failed", handlerError);
    }
  }

  // --- Internal helpers ---

  #isValidModel(model: ScopedModelRefPatch): boolean {
    if (!isSupportedProviderId(model.provider)) return false;
    if (model.type !== undefined && !isScopedModelType(model.type)) return false;
    return (
      this.#models.getModelOfType(
        normalizeScopedModelType(model.type),
        model.provider,
        model.modelId,
      ) !== undefined
    );
  }

  #assertValidModel(model: ScopedModelRefPatch): void {
    if (!isSupportedProviderId(model.provider)) {
      throw new Error(`Unsupported provider: ${model.provider}`);
    }
    if (model.type !== undefined && !isScopedModelType(model.type)) {
      throw new Error(`Unsupported model type: ${String(model.type)}`);
    }
    const type = normalizeScopedModelType(model.type);
    const found = this.#models.getModelOfType(type, model.provider, model.modelId);
    if (found === undefined) {
      throw new Error(`Unknown ${type} model ${model.provider}/${model.modelId}`);
    }
  }

  #assertAllowedModel(model: ModelRef): void {
    this.#assertValidModel(model);
    if (!isModelIncluded(model, this.#settings.enabledModels)) {
      throw new Error("该模型已在项目设置中禁用，请选择其他已启用的模型。");
    }
  }

  #assertModelSupportsImages(model: ModelRef | undefined): void {
    if (model === undefined) {
      throw new Error("请先选择一个支持图像输入的模型后再发送图片。");
    }
    const resolved = this.#models.getModel(model.provider, model.modelId);
    if (resolved === undefined || !resolved.input.includes("image")) {
      throw new Error("当前模型不支持图像输入，请切换到支持图像的模型后再发送图片。");
    }
  }

  async #resolveConversationEffectiveModel(
    conversationId: ConversationId,
  ): Promise<ModelRef | undefined> {
    return this.#harness.commit(async (tx) => {
      const agent = await tx.doc(AgentDoc, conversationId);
      if (agent.model !== undefined) {
        return { provider: agent.model.provider, modelId: agent.model.modelId };
      }
      return this.#settings.defaultModel;
    }, BACKGROUND_CONTEXT);
  }

  async #submitPromptInternal(
    username: string,
    input: Extract<ClientCommand, { type: "prompt.submit" }>,
  ): Promise<{
    readonly conversationId: ConversationId;
    readonly created: boolean;
    readonly submissionId: SubmissionId;
  }> {
    const images = input.images ?? [];
    const text = input.content ?? "";
    if (text.length === 0 && images.length === 0) {
      throw new Error("请输入消息内容或添加至少一张图片。");
    }

    let conversation: Conversation;
    let created = false;
    if (input.conversationId === undefined) {
      if (input.model !== undefined) {
        this.#assertAllowedModel(input.model);
      }
      const effectiveModel = input.model ?? this.#settings.defaultModel;
      if (images.length > 0) {
        this.#assertModelSupportsImages(effectiveModel);
      }

      const requestedGrantId = input.envGrantId ?? this.#resolveEffectiveDefaultEnvGrantId();
      const resolvedEnvGrant = await this.#resolveRequestedEnvGrant(requestedGrantId);
      const resolvedCwd = input.envCwd?.trim() || resolvedEnvGrant.defaultCwd.trim() || undefined;
      const resolvedPowerShell = resolvedEnvGrant.hasPowerShell;

      const result = await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(ConversationCommandReceipts, input.requestId, null);
        const existing = doc.receipt;
        if (existing !== undefined) {
          return { conversationId: existing.conversationId, created: false };
        }
        const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
        const clampedThinking = this.#clampThinkingLevelForModel(
          effectiveModel,
          input.thinkingLevel ?? this.#settings.defaultThinkingLevel ?? "off",
        );
        await configure(tx, conv.id, {
          ...(input.model === undefined ? {} : { model: input.model }),
          ...(input.model === undefined && input.thinkingLevel === undefined
            ? {}
            : { thinkingLevel: clampedThinking }),
          ...(resolvedPowerShell ? { extensions: { add: [this.#powershellToolExtension] } } : {}),
          ...(resolvedCwd === undefined ? {} : { cwd: resolvedCwd }),
        });
        const envDoc = await tx.doc(ConversationEnvDoc, conv.id);
        envDoc.grantId = resolvedEnvGrant.id;
        doc.receipt = {
          command: "prompt.submit",
          conversationId: conv.id,
        };
        return { conversationId: conv.id, created: true };
      }, BACKGROUND_CONTEXT);
      created = result.created;
      conversation = await this.#requireConversation(result.conversationId);
    } else {
      conversation = await this.#requireConversation(input.conversationId as ConversationId);
      const boundState = await this.#harness.commit(async (tx) => {
        const envDoc = await tx.doc(ConversationEnvDoc, conversation.id);
        const agent = await tx.doc(AgentDoc, conversation.id);
        return {
          grantId: envDoc.grantId ?? BUILTIN_SANDBOX_ENV_ID,
          hasPowerShellExtension: hasAgentExtension(
            agent.extensions,
            POWERSHELL_TOOL_EXTENSION_NAME,
          ),
        };
      }, BACKGROUND_CONTEXT);
      if (!isBuiltinSandboxEnvId(boundState.grantId)) {
        const projectId = this.#projectId;
        const grant =
          projectId === undefined
            ? null
            : await getProjectEnvGrant.run(this.env.DB, {
                id: boundState.grantId,
                project_id: projectId,
              });
        if (grant === null) {
          throw new Error("该对话绑定的执行环境已被撤销，请新建对话或分叉至云端沙盒。");
        }
        const hostOs = await this.#envManager.resolveHostOsForGrant(grant);
        if (hostOs !== undefined) {
          const wantPowerShell = hostOs === "windows";
          if (wantPowerShell !== boundState.hasPowerShellExtension) {
            await this.#harness.commit(async (tx) => {
              await configure(tx, conversation.id, {
                extensions: wantPowerShell ? { add: [this.#powershellToolExtension] } : null,
              });
            }, BACKGROUND_CONTEXT);
          }
        }
      }
      if (images.length > 0) {
        const effectiveModel = await this.#resolveConversationEffectiveModel(conversation.id);
        this.#assertModelSupportsImages(effectiveModel);
      }
    }

    if (created) {
      const chars = [...text.trim().replace(/\s+/g, " ")];
      if (chars.length > 0) {
        const title =
          chars.length > 20 ? `${chars.slice(0, 20).join("").trimEnd()}…` : chars.join("");
        await this.#setConversationTitle(conversation.id, title);
      }
      await this.#broadcastSessionSnapshot();
    }

    await this.#arm({ ...this.#harness.wake(), active: true });
    const submission = await conversation.submit(
      {
        type: "input",
        content: buildAttributedUserInput(username, text, images),
        requestId: input.requestId,
        whenBusy: input.whenBusy,
      },
      BACKGROUND_CONTEXT,
    );

    return { conversationId: conversation.id, created, submissionId: submission.id };
  }

  async #forkConversationInternal(
    username: string,
    sourceId: ConversationId,
    input: Extract<ClientCommand, { type: "conversation.fork" }>,
  ): Promise<{
    readonly conversationId: ConversationId;
    readonly created: boolean;
    readonly submissionId?: SubmissionId;
  }> {
    await this.#requireConversation(sourceId);
    const images = input.initialImages ?? [];
    const initialText = input.initialPrompt ?? "";
    const hasInitialInput = initialText.length > 0 || images.length > 0;

    if (images.length > 0) {
      const effectiveModel = await this.#resolveConversationEffectiveModel(sourceId);
      this.#assertModelSupportsImages(effectiveModel);
    }

    const forkResult = await this.#harness.commit(async (tx) => {
      const receiptDoc = await tx.doc(ConversationCommandReceipts, input.requestId, null);
      if (receiptDoc.receipt !== undefined) {
        return {
          conversationId: receiptDoc.receipt.conversationId,
          created: false,
          inheritedTitle: undefined as string | undefined,
          isStandalone: input.mode === "fork",
        };
      }

      const allRecords = await this.#scanAllConversations(tx);
      const topology = resolveTreeTopology(allRecords, this.#conversationMeta);
      const sourceSummary = topology.summaryById.get(sourceId);
      const sourceRootId = sourceSummary?.rootId ?? sourceId;
      const rootMetaTitle =
        this.#conversationMeta[String(sourceRootId)]?.title ??
        this.#conversationMeta[String(sourceId)]?.title;

      let targetParentId: ConversationId = sourceId;
      let targetAt: EntryId | undefined;

      if (input.beforeEntryId !== undefined) {
        const beforeId = input.beforeEntryId as EntryId;
        const visibleCheck = await tx.scanEntries(
          { conversationId: sourceId, minEntryId: beforeId, maxEntryId: beforeId },
          1,
        );
        if (visibleCheck.items.length === 0) {
          throw new Error(`Entry ${beforeId} is not visible in conversation ${sourceId}`);
        }
        if (beforeId > 1) {
          const prevPage = await tx.scanEntries(
            {
              conversationId: sourceId,
              maxEntryId: (beforeId - 1) as EntryId,
              order: "descending",
            },
            1,
          );
          const prevEntry = prevPage.items[0];
          if (prevEntry !== undefined) {
            targetAt = prevEntry.id;
            const ownerSummary = topology.summaryById.get(prevEntry.conversationId);
            if (ownerSummary !== undefined && ownerSummary.rootId === sourceRootId) {
              targetParentId = prevEntry.conversationId;
            }
          }
        }
      } else if (input.atEntryId !== undefined) {
        const atId = input.atEntryId as EntryId;
        const visibleCheck = await tx.scanEntries(
          { conversationId: sourceId, minEntryId: atId, maxEntryId: atId },
          1,
        );
        const targetEntry = visibleCheck.items[0];
        if (targetEntry === undefined) {
          throw new Error(`Entry ${atId} is not visible in conversation ${sourceId}`);
        }
        targetAt = targetEntry.id;
        const ownerSummary = topology.summaryById.get(targetEntry.conversationId);
        if (ownerSummary !== undefined && ownerSummary.rootId === sourceRootId) {
          targetParentId = targetEntry.conversationId;
        }
      } else {
        const latestId = await tx.latestEntryId(sourceId);
        if (latestId !== undefined) {
          targetAt = latestId;
          const latestPage = await tx.scanEntries(
            { conversationId: sourceId, minEntryId: latestId, maxEntryId: latestId },
            1,
          );
          const latestEntry = latestPage.items[0];
          if (latestEntry !== undefined) {
            const ownerSummary = topology.summaryById.get(latestEntry.conversationId);
            if (ownerSummary !== undefined && ownerSummary.rootId === sourceRootId) {
              targetParentId = latestEntry.conversationId;
            }
          }
        }
      }

      const sourceAgent = await tx.doc(AgentDoc, sourceId);
      const sourceEnv = await tx.doc(ConversationEnvDoc, sourceId);
      const copiedModel = sourceAgent.model;
      const copiedThinking = sourceAgent.thinkingLevel;
      const copiedGrantId = input.resetEnv
        ? BUILTIN_SANDBOX_ENV_ID
        : (sourceEnv.grantId ?? BUILTIN_SANDBOX_ENV_ID);
      const copiedCwd = input.resetEnv
        ? BUILTIN_SANDBOX_DEFAULT_CWD
        : (sourceAgent.cwd ??
          (isBuiltinSandboxEnvId(copiedGrantId) ? BUILTIN_SANDBOX_DEFAULT_CWD : undefined));
      const copiedHasPowerShell =
        !input.resetEnv &&
        hasAgentExtension(sourceAgent.extensions, POWERSHELL_TOOL_EXTENSION_NAME);

      let forkedRecord: ConversationRecord;
      if (targetAt !== undefined) {
        forkedRecord = await tx.forkConversation(targetParentId, targetAt, {
          ownership: { kind: "ownerless" },
        });
        if (input.resetEnv) {
          const forkedEnv = await tx.doc(ConversationEnvDoc, forkedRecord.id);
          forkedEnv.grantId = BUILTIN_SANDBOX_ENV_ID;
          await configure(tx, forkedRecord.id, {
            extensions: null,
            cwd: BUILTIN_SANDBOX_DEFAULT_CWD,
          });
        }
      } else {
        forkedRecord = await tx.createConversation({
          ownership: { kind: "ownerless" },
        });
        await configure(tx, forkedRecord.id, {
          ...(copiedModel === undefined ? {} : { model: copiedModel }),
          ...(copiedThinking === undefined ? {} : { thinkingLevel: copiedThinking }),
          ...(copiedHasPowerShell ? { extensions: { add: [this.#powershellToolExtension] } } : {}),
          ...(copiedCwd === undefined ? {} : { cwd: copiedCwd }),
        });
        const forkedEnv = await tx.doc(ConversationEnvDoc, forkedRecord.id);
        forkedEnv.grantId = copiedGrantId;
      }

      receiptDoc.receipt = {
        command: "conversation.fork",
        conversationId: forkedRecord.id,
      };

      return {
        conversationId: forkedRecord.id,
        created: true,
        inheritedTitle: rootMetaTitle,
        isStandalone: input.mode === "fork" || targetAt === undefined,
      };
    }, BACKGROUND_CONTEXT);

    if (forkResult.created) {
      if (!input.resetEnv) {
        await this.#copyLockedEnvContext(sourceId, forkResult.conversationId);
      }
      const key = String(forkResult.conversationId);
      const nextEntry: ConversationMetaEntry = {
        ...this.#conversationMeta[key],
        ...(forkResult.isStandalone ? { standalone: true } : {}),
        ...(input.title !== undefined
          ? { title: input.title }
          : forkResult.isStandalone && forkResult.inheritedTitle !== undefined
            ? { title: `${forkResult.inheritedTitle}（分支）`.slice(0, 100) }
            : {}),
      };
      if (nextEntry.title !== undefined || nextEntry.standalone) {
        const nextMeta: Record<string, ConversationMetaEntry> = {
          ...this.#conversationMeta,
          [key]: nextEntry,
        };
        await this.ctx.storage.put(CONVERSATION_META_STORAGE_KEY, nextMeta);
        this.#conversationMeta = nextMeta;
      }
      await this.#broadcastSessionSnapshot();
    }

    let submissionId: SubmissionId | undefined;
    if (hasInitialInput) {
      const forkedConversation = await this.#requireConversation(forkResult.conversationId);
      await this.#arm({ ...this.#harness.wake(), active: true });
      const submission = await forkedConversation.submit(
        {
          type: "input",
          content: buildAttributedUserInput(username, initialText, images),
          requestId: input.requestId,
          whenBusy: "followUp",
        },
        BACKGROUND_CONTEXT,
      );
      submissionId = submission.id;
    }

    return {
      conversationId: forkResult.conversationId,
      created: forkResult.created,
      ...(submissionId === undefined ? {} : { submissionId }),
    };
  }

  #clampThinkingLevelForModel(
    model: ModelRef | undefined,
    level: ModelThinkingLevel,
  ): ModelThinkingLevel {
    if (model === undefined) return level;
    const resolved = this.#models.getModel(model.provider, model.modelId);
    if (resolved === undefined) return level;
    return clampThinkingLevel(resolved, level);
  }

  async #connect(server: WebSocket): Promise<void> {
    await this.#sendSessionSnapshot(server);
  }

  async #processMessage(socket: WebSocket, message: WSMessage): Promise<void> {
    if (typeof message !== "string") {
      this.#send(socket, {
        type: "error",
        error: { code: "invalid_message", message: "Binary messages are not supported" },
      });
      socket.close(1002, "Binary protocol frame");
      return;
    }

    if (message.length > MAX_CLIENT_FRAME_CHARACTERS) {
      this.#send(socket, {
        type: "error",
        error: { code: "frame_too_large", message: "Command frame exceeds the size limit" },
      });
      socket.close(1009, "Command frame too large");
      return;
    }

    let command: ClientCommand;
    try {
      command = parseClientCommand(message);
    } catch (error) {
      if (!(error instanceof InvalidClientCommand)) throw error;
      this.#send(socket, {
        type: "error",
        error: { code: "invalid_command", message: error.message },
      });
      socket.close(1002, "Invalid command frame");
      return;
    }

    try {
      await this.#handleCommand(socket, command);
    } catch (error) {
      reportError("Session command failed", error, { command: command.type });
      this.#send(socket, {
        type: "command.result",
        command: command.type,
        requestId: command.requestId,
        ok: false,
        error: {
          code: "command_failed",
          message: error instanceof Error ? error.message : "Command failed",
        },
      });
    }
  }

  async #handleCommand(socket: WebSocket, command: ClientCommand): Promise<void> {
    switch (command.type) {
      case "conversation.open": {
        await this.#requireConversation(command.conversationId as ConversationId);
        const watchId = await this.#watchConversation(
          socket,
          command.conversationId as ConversationId,
          {
            ...(command.afterEntryId === undefined ? {} : { afterEntryId: command.afterEntryId }),
            ...(command.windowMin === undefined ? {} : { windowMin: command.windowMin }),
          },
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: command.conversationId,
          ...(watchId === undefined ? {} : { watchId }),
        });
        return;
      }

      case "conversation.detach": {
        await this.#stopView(socket);
        const state = connectionState(socket);
        if (state !== null) {
          setConnectionState(socket, {
            userId: state.userId,
            username: state.username,
            ...(state.watchId === undefined ? {} : { watchId: state.watchId }),
          });
        }
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
        });
        return;
      }

      case "conversation.rename": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        await this.#setConversationTitle(conversation.id, command.title);
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
        });
        return;
      }

      case "conversation.delete": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        const idsToDelete: readonly number[] = command.cascade
          ? await this.#harness.commit(async (tx) => {
              const allRecords = await this.#scanAllConversations(tx);
              return collectCascadeDeleteIds(conversation.id, allRecords, this.#conversationMeta);
            }, BACKGROUND_CONTEXT)
          : [conversation.id];

        const deletedSet = new Set<number>(idsToDelete);
        const nextMeta: Record<string, ConversationMetaEntry> = { ...this.#conversationMeta };

        for (const targetId of idsToDelete) {
          const cid = targetId as ConversationId;
          const runningBash = this.#activeUserBash.get(cid);
          if (runningBash !== undefined) {
            runningBash.abortController.abort(new Error("Conversation deleted"));
          }
          const conv = await this.#harness.conversation(cid, BACKGROUND_CONTEXT);
          await conv?.abort(BACKGROUND_CONTEXT, { background: true }).catch(() => undefined);
          const key = String(targetId);
          nextMeta[key] = { ...nextMeta[key], deleted: true };
        }

        await this.ctx.storage.put(CONVERSATION_META_STORAGE_KEY, nextMeta);
        this.#conversationMeta = nextMeta;
        await this.#deleteLockedEnvContexts(idsToDelete);

        for (const conn of this.#connections()) {
          const connState = connectionState(conn);
          if (connState?.conversationId !== undefined && deletedSet.has(connState.conversationId)) {
            const deletedId = connState.conversationId;
            await this.#stopView(conn);
            setConnectionState(conn, {
              userId: connState.userId,
              username: connState.username,
              ...(connState.watchId === undefined ? {} : { watchId: connState.watchId }),
            });
            this.#send(conn, { type: "conversation.deleted", conversationId: deletedId });
          }
        }
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
        });
        return;
      }

      case "conversation.fork": {
        const state = connectionState(socket);
        const forkResult = await this.#forkConversationInternal(
          state?.username ?? "User",
          command.conversationId as ConversationId,
          command,
        );
        await this.#watchConversation(socket, forkResult.conversationId);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: forkResult.conversationId,
          ...(forkResult.submissionId === undefined
            ? {}
            : { submissionId: forkResult.submissionId }),
        });
        return;
      }

      case "conversation.tree": {
        const targetId = command.conversationId as ConversationId;
        await this.#requireConversation(targetId);
        const tree = await this.#buildConversationTree(targetId);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: targetId,
          tree,
        });
        return;
      }

      case "conversation.entries": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        const page = await conversation.entries(
          {
            ...(command.minEntryId === undefined
              ? {}
              : { minEntryId: command.minEntryId as EntryId }),
            ...(command.maxEntryId === undefined
              ? {}
              : { maxEntryId: command.maxEntryId as EntryId }),
            order: command.order ?? "descending",
          },
          command.limit,
          undefined,
          BACKGROUND_CONTEXT,
        );
        const projectedItems = await Promise.all(
          page.items.map((item) => projectEntryRecord(item, this.#mediaKey)),
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
          page: {
            items: projectedItems,
            ...(page.next === undefined ? {} : { next: page.next }),
          },
        });
        return;
      }

      case "prompt.submit": {
        const state = connectionState(socket);
        if (command.conversationId !== undefined) {
          await this.#ensureViewsRestoredForConversation(
            command.conversationId as ConversationId,
            socket,
          );
        }
        const result = await this.#submitPromptInternal(state?.username ?? "User", command);

        if (command.conversationId === undefined) {
          await this.#watchConversation(socket, result.conversationId);
        }

        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: result.conversationId,
          submissionId: result.submissionId,
        });
        return;
      }

      case "conversation.model": {
        const id = command.conversationId as ConversationId;
        this.#assertAllowedModel(command.model);
        await this.#requireConversation(id);
        await this.#ensureViewsRestoredForConversation(id, socket);
        await this.#harness.commit(async (tx) => {
          const agent = await tx.doc(AgentDoc, id);
          const nextThinkingLevel = this.#clampThinkingLevelForModel(
            command.model,
            agent.thinkingLevel ?? this.#settings.defaultThinkingLevel ?? "off",
          );
          await configure(tx, id, { model: command.model, thinkingLevel: nextThinkingLevel });
        }, BACKGROUND_CONTEXT);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: id,
        });
        return;
      }

      case "conversation.thinking": {
        const id = command.conversationId as ConversationId;
        await this.#requireConversation(id);
        await this.#ensureViewsRestoredForConversation(id, socket);
        await this.#harness.commit(async (tx) => {
          const agent = await tx.doc(AgentDoc, id);
          const effectiveModel = agent.model ?? this.#settings.defaultModel;
          const clamped = this.#clampThinkingLevelForModel(effectiveModel, command.thinkingLevel);
          await configure(tx, id, { thinkingLevel: clamped });
        }, BACKGROUND_CONTEXT);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: id,
        });
        return;
      }

      case "conversation.env": {
        const id = command.conversationId as ConversationId;
        await this.#requireConversation(id);
        await this.#ensureViewsRestoredForConversation(id, socket);

        const resolvedGrant = await this.#resolveRequestedEnvGrant(command.envGrantId);
        const resolvedCwd = command.envCwd?.trim() || resolvedGrant.defaultCwd.trim() || undefined;
        const resolvedPowerShell = resolvedGrant.hasPowerShell;

        await this.#harness.commit(async (tx) => {
          const latest = await tx.latestEntryId(id);
          const inbox = await tx.doc(InboxDoc, id);
          if (latest !== undefined || inbox.items.length > 0) {
            throw new Error("对话已开始，执行环境已锁定。如需切换环境，请新建或分叉对话。");
          }
          const envDoc = await tx.doc(ConversationEnvDoc, id);
          envDoc.grantId = resolvedGrant.id;
          await configure(tx, id, {
            extensions: resolvedPowerShell ? { add: [this.#powershellToolExtension] } : null,
            cwd: resolvedCwd ?? null,
          });
        }, BACKGROUND_CONTEXT);

        await this.#deleteLockedEnvContexts([Number(id)]);
        await this.#broadcastSessionSnapshot();
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: id,
        });
        return;
      }

      case "conversation.abort": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        await this.#ensureViewsRestoredForConversation(conversation.id, socket);
        await conversation.abort(BACKGROUND_CONTEXT);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
        });
        return;
      }

      case "conversation.compact": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        await this.#ensureViewsRestoredForConversation(conversation.id, socket);

        const preflight = await this.#harness.commit(async (tx) => {
          const live = await tx.doc(LiveDoc, conversation.id);
          const agent = await tx.doc(AgentDoc, conversation.id);
          const model =
            agent.model === undefined
              ? undefined
              : { provider: agent.model.provider, modelId: agent.model.modelId };
          const modelKey = model === undefined ? undefined : `${model.provider}/${model.modelId}`;
          const keepRecentTokens =
            (modelKey === undefined
              ? undefined
              : agent.compaction?.modelOverrides?.[modelKey]?.keepRecentTokens) ??
            agent.compaction?.keepRecentTokens ??
            DEFAULT_COMPACTION_POLICY.keepRecentTokens;
          return {
            compacting: (live.compactions?.length ?? 0) > 0,
            model,
            keepRecentTokens,
          };
        }, BACKGROUND_CONTEXT);

        if (preflight.compacting) {
          throw new Error("正在压缩上下文，请稍候。");
        }

        const modelRef = preflight.model;
        if (
          modelRef === undefined ||
          this.#models.getModel(modelRef.provider, modelRef.modelId) === undefined
        ) {
          throw new Error("当前对话尚未配置可用模型，无法压缩上下文。");
        }

        const contextView = await conversation.context(BACKGROUND_CONTEXT);
        if (!hasCompactableRange(contextView, preflight.keepRecentTokens)) {
          throw new Error("当前上下文较短，暂无可压缩的历史消息。");
        }

        await conversation.compact(undefined, BACKGROUND_CONTEXT);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
        });
        return;
      }

      case "env.fileSearch": {
        const result = await this.#handleFileSearch(command);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          fileSearch: result,
        });
        return;
      }

      case "bash.exec": {
        const state = connectionState(socket);
        if (command.conversationId !== undefined) {
          await this.#ensureViewsRestoredForConversation(
            command.conversationId as ConversationId,
            socket,
          );
        }
        const started = await this.#startUserBash(state?.username ?? "User", command);

        if (command.conversationId === undefined) {
          await this.#watchConversation(socket, started.conversationId);
        }

        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: started.conversationId,
        });
        return;
      }

      case "bash.abort": {
        const cid = command.conversationId as ConversationId;
        const active = this.#activeUserBash.get(cid);
        if (active !== undefined) {
          active.abortController.abort(new Error("Command aborted by user"));
        }
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: cid,
        });
        return;
      }
    }
  }

  #closeFileSearchEntry(entry: CachedFileSearch): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.#fileSearches.get(entry.key) === entry) {
      this.#fileSearches.delete(entry.key);
    }
    void entry.search.close(BACKGROUND_CONTEXT).catch(() => undefined);
  }

  #closeAllFileSearches(): void {
    for (const entry of Array.from(this.#fileSearches.values())) {
      this.#closeFileSearchEntry(entry);
    }
  }

  #touchFileSearchEntry(entry: CachedFileSearch): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      this.#closeFileSearchEntry(entry);
    }, FILE_SEARCH_IDLE_TTL_MS);
  }

  async #handleFileSearch(
    command: Extract<ClientCommand, { type: "env.fileSearch" }>,
  ): Promise<FileSearchResultPayload> {
    const empty: FileSearchResultPayload = { matches: [], complete: true, truncated: false };
    let grantId: string;
    let cwd: string | undefined;

    if (command.conversationId !== undefined) {
      const cid = command.conversationId as ConversationId;
      await this.#requireConversation(cid);
      const bound = await this.#harness.commit(async (tx) => {
        const [envDoc, agentDoc] = await Promise.all([
          tx.doc(ConversationEnvDoc, cid),
          tx.doc(AgentDoc, cid),
        ]);
        return { grantId: envDoc.grantId ?? BUILTIN_SANDBOX_ENV_ID, cwd: agentDoc.cwd };
      }, BACKGROUND_CONTEXT);
      grantId = bound.grantId;
      cwd = bound.cwd;
    } else {
      grantId = command.envGrantId ?? this.#resolveEffectiveDefaultEnvGrantId();
      cwd = command.envCwd ?? undefined;
    }

    const signal = AbortSignal.timeout(FILE_SEARCH_TIMEOUT_MS);
    const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
    let resolved;
    try {
      resolved = await this.#envManager.resolveDetailedEnvByGrant(grantId, cwd, context);
    } catch {
      return empty;
    }

    const openFileSearch = resolved.env.openFileSearch?.bind(resolved.env);
    if (openFileSearch === undefined) return empty;

    const cacheKey = `${resolved.grantId}\0${resolved.cwd}`;
    const limit = command.limit ?? FILE_SEARCH_DEFAULT_LIMIT;

    const openFresh = async (): Promise<CachedFileSearch | undefined> => {
      const opened = await openFileSearch(
        resolved.cwd,
        {
          gitignore: true,
          exclude: [".git"],
          defer: FILE_SEARCH_DEFER_DIRS,
        },
        context,
      );
      if (!opened.ok) {
        return undefined;
      }
      const existing = this.#fileSearches.get(cacheKey);
      if (existing !== undefined) {
        this.#closeFileSearchEntry(existing);
      }
      const entry: CachedFileSearch = {
        key: cacheKey,
        search: opened.value,
        idleTimer: null,
      };
      this.#fileSearches.set(cacheKey, entry);
      this.#touchFileSearchEntry(entry);
      return entry;
    };

    let entry = this.#fileSearches.get(cacheKey);
    if (entry === undefined) {
      entry = await openFresh();
      if (entry === undefined) return empty;
    } else {
      this.#touchFileSearchEntry(entry);
    }

    let result = await entry.search.query(command.query, { limit }, context);
    if (!result.ok && result.error.code !== "aborted") {
      // Cached handle may have been invalidated by an idle sandbox or host reconnect; reopen once.
      this.#closeFileSearchEntry(entry);
      entry = await openFresh();
      if (entry === undefined) return empty;
      result = await entry.search.query(command.query, { limit }, context);
    }
    if (!result.ok) {
      return empty;
    }

    this.#touchFileSearchEntry(entry);
    return {
      matches: result.value.matches.map((match) => ({
        path: match.path,
        dir: match.dir,
        ...(match.marks === undefined ? {} : { marks: match.marks }),
      })),
      complete: result.value.complete,
      truncated: result.value.truncated,
    };
  }

  #snapshotActiveUserBash(active: ActiveUserBash): ActiveUserBashState {
    const snapshot = active.buffer.snapshot();
    return {
      requestId: active.requestId,
      command: active.command,
      excludeFromContext: active.excludeFromContext,
      username: active.username,
      cwd: active.cwd,
      startedAt: active.startedAt,
      output: snapshot.text,
      ...(snapshot.droppedLines > 0 ? { droppedLines: snapshot.droppedLines } : {}),
      ...(snapshot.droppedBytes > 0 ? { droppedBytes: snapshot.droppedBytes } : {}),
    };
  }

  #broadcastToConversation(conversationId: number, event: ServerEvent): void {
    const message = JSON.stringify(event);
    for (const socket of this.#connections()) {
      if (connectionState(socket)?.conversationId === conversationId) {
        this.#sendMessage(socket, message);
      }
    }
  }

  #scheduleUserBashFlush(active: ActiveUserBash): void {
    active.dirty = true;
    if (active.flushTimer !== null) return;
    active.flushTimer = setTimeout(() => {
      active.flushTimer = null;
      if (!active.dirty || this.#activeUserBash.get(active.conversationId) !== active) return;
      active.dirty = false;
      this.#broadcastToConversation(active.conversationId, {
        type: "bash.status",
        conversationId: active.conversationId,
        active: this.#snapshotActiveUserBash(active),
      });
    }, USER_BASH_STREAM_INTERVAL_MS);
  }

  async #startUserBash(
    username: string,
    command: Extract<ClientCommand, { type: "bash.exec" }>,
  ): Promise<{ readonly conversationId: ConversationId }> {
    let conversation: Conversation;
    let grantId: string;
    let initialCwd: string | undefined;
    let created = false;

    if (command.conversationId === undefined) {
      if (command.model !== undefined) {
        this.#assertAllowedModel(command.model);
      }
      const effectiveModel = command.model ?? this.#settings.defaultModel;
      const requestedGrantId = command.envGrantId ?? this.#resolveEffectiveDefaultEnvGrantId();
      const resolvedEnvGrant = await this.#resolveRequestedEnvGrant(requestedGrantId);
      const resolvedCwd = command.envCwd?.trim() || resolvedEnvGrant.defaultCwd.trim() || undefined;
      const resolvedPowerShell = resolvedEnvGrant.hasPowerShell;

      const result = await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(ConversationCommandReceipts, command.requestId, null);
        const existing = doc.receipt;
        if (existing !== undefined) {
          return { conversationId: existing.conversationId, created: false };
        }
        const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
        const clampedThinking = this.#clampThinkingLevelForModel(
          effectiveModel,
          command.thinkingLevel ?? this.#settings.defaultThinkingLevel ?? "off",
        );
        await configure(tx, conv.id, {
          ...(command.model === undefined ? {} : { model: command.model }),
          ...(command.model === undefined && command.thinkingLevel === undefined
            ? {}
            : { thinkingLevel: clampedThinking }),
          ...(resolvedPowerShell ? { extensions: { add: [this.#powershellToolExtension] } } : {}),
          ...(resolvedCwd === undefined ? {} : { cwd: resolvedCwd }),
        });
        const envDoc = await tx.doc(ConversationEnvDoc, conv.id);
        envDoc.grantId = resolvedEnvGrant.id;
        doc.receipt = {
          command: "bash.exec",
          conversationId: conv.id,
        };
        return { conversationId: conv.id, created: true };
      }, BACKGROUND_CONTEXT);
      created = result.created;
      conversation = await this.#requireConversation(result.conversationId);
      grantId = resolvedEnvGrant.id;
      initialCwd = resolvedCwd;
    } else {
      conversation = await this.#requireConversation(command.conversationId as ConversationId);
      if (this.#activeUserBash.has(conversation.id)) {
        throw new Error("当前对话已有命令正在执行，请等待完成或先停止。");
      }
      const bound = await this.#harness.commit(async (tx) => {
        const [envDoc, agentDoc] = await Promise.all([
          tx.doc(ConversationEnvDoc, conversation.id),
          tx.doc(AgentDoc, conversation.id),
        ]);
        return { grantId: envDoc.grantId ?? BUILTIN_SANDBOX_ENV_ID, cwd: agentDoc.cwd };
      }, BACKGROUND_CONTEXT);
      if (!isBuiltinSandboxEnvId(bound.grantId)) {
        const projectId = this.#projectId;
        const grant =
          projectId === undefined
            ? null
            : await getProjectEnvGrant.run(this.env.DB, {
                id: bound.grantId,
                project_id: projectId,
              });
        if (grant === null) {
          throw new Error("该对话绑定的执行环境已被撤销，请新建对话或分叉至云端沙盒。");
        }
        initialCwd = bound.cwd ?? grant.default_cwd;
      } else {
        initialCwd = bound.cwd ?? BUILTIN_SANDBOX_DEFAULT_CWD;
      }
      grantId = bound.grantId;
    }

    if (this.#activeUserBash.has(conversation.id)) {
      throw new Error("当前对话已有命令正在执行，请等待完成或先停止。");
    }

    if (created) {
      const prefix = command.excludeFromContext ? "!!" : "!";
      const compact = `${prefix}${command.command.replace(/\s+/g, " ")}`;
      const chars = [...compact];
      const title =
        chars.length > 20 ? `${chars.slice(0, 20).join("").trimEnd()}…` : chars.join("");
      await this.#setConversationTitle(conversation.id, title);
      await this.#broadcastSessionSnapshot();
    }

    const active: ActiveUserBash = {
      conversationId: conversation.id,
      requestId: command.requestId,
      command: command.command,
      excludeFromContext: command.excludeFromContext,
      username,
      cwd: initialCwd?.trim() || BUILTIN_SANDBOX_DEFAULT_CWD,
      startedAt: Date.now(),
      abortController: new AbortController(),
      buffer: new OutputBuffer({
        maxLines: USER_BASH_MAX_LINES,
        maxBytes: USER_BASH_MAX_BYTES,
        retain: "tail",
      }),
      flushTimer: null,
      dirty: false,
    };

    this.#activeUserBash.set(conversation.id, active);
    this.#broadcastToConversation(conversation.id, {
      type: "bash.status",
      conversationId: conversation.id,
      active: this.#snapshotActiveUserBash(active),
    });

    this.ctx.waitUntil(this.#runUserBash(conversation, active, grantId, initialCwd));
    return { conversationId: conversation.id };
  }

  async #runUserBash(
    conversation: Conversation,
    active: ActiveUserBash,
    grantId: string,
    requestedCwd: string | undefined,
  ): Promise<void> {
    const execContext = withAbortSignal(active.abortController.signal, BACKGROUND_CONTEXT);
    let exitCode: number | undefined;
    let cancelled = false;
    let fullOutputPath: string | undefined;
    let errorMessage: string | undefined;

    try {
      const resolved = await this.#envManager.resolveDetailedEnvByGrant(
        grantId,
        requestedCwd,
        execContext,
      );
      if (resolved.cwd !== active.cwd) {
        active.cwd = resolved.cwd;
        this.#broadcastToConversation(active.conversationId, {
          type: "bash.status",
          conversationId: active.conversationId,
          active: this.#snapshotActiveUserBash(active),
        });
      }

      const result = await resolved.env.exec(
        active.command,
        {
          cwd: resolved.cwd,
          inheritEnv: true,
          onOutput: (text, _ctx, info) => {
            if (active.buffer.push(text, info.skipped)) {
              this.#scheduleUserBashFlush(active);
            }
          },
          spill: {
            afterBytes: USER_BASH_MAX_BYTES,
            afterLines: USER_BASH_MAX_LINES,
          },
          window: {
            maxBytes: USER_BASH_MAX_BYTES,
            maxLines: USER_BASH_MAX_LINES,
            minIntervalMs: USER_BASH_STREAM_INTERVAL_MS,
            bytesPerSecond: 100_000,
          },
        },
        execContext,
      );

      if (result.ok) {
        exitCode = result.value.exitCode;
        fullOutputPath = result.value.spillPath;
      } else {
        fullOutputPath = result.error.spillPath;
        if (result.error.code === "aborted" || active.abortController.signal.aborted) {
          cancelled = true;
        } else {
          errorMessage = result.error.message;
        }
      }
    } catch (error) {
      if (active.abortController.signal.aborted) {
        cancelled = true;
      } else {
        errorMessage = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (active.flushTimer !== null) {
        clearTimeout(active.flushTimer);
        active.flushTimer = null;
      }
      active.buffer.end();
    }

    const isDeleted = this.#conversationMeta[String(active.conversationId)]?.deleted === true;
    try {
      if (!isDeleted) {
        const snapshot = active.buffer.snapshot();
        const truncated = snapshot.droppedBytes > 0 || snapshot.droppedLines > 0;
        const completedAt = Date.now();
        const data: UserBashEntryData = {
          requestId: active.requestId,
          command: active.command,
          output: snapshot.text,
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(cancelled ? { cancelled: true } : {}),
          ...(truncated ? { truncated: true } : {}),
          ...(fullOutputPath === undefined ? {} : { fullOutputPath }),
          ...(errorMessage === undefined ? {} : { error: errorMessage }),
          excludeFromContext: active.excludeFromContext,
          username: active.username,
          cwd: active.cwd,
          at: completedAt,
          durationMs: Math.max(0, completedAt - active.startedAt),
        };
        await this.#ensureViewsRestoredForConversation(active.conversationId);
        await conversation.submit(
          {
            type: "write",
            requestId: `bash:${active.requestId}`,
            entry: {
              kind: USER_BASH_ENTRY_KIND,
              data: copyJson(data as unknown as JsonObject, { omitUndefinedProperties: true }),
              ...(active.excludeFromContext
                ? {}
                : {
                    model: [
                      {
                        role: "user",
                        content: [{ type: "text", text: formatUserBashModelText(data) }],
                        timestamp: completedAt,
                      },
                    ],
                  }),
            },
          },
          BACKGROUND_CONTEXT,
        );
      }
    } catch (error) {
      reportError("Failed to record user bash entry", error, {
        conversationId: active.conversationId,
      });
    } finally {
      if (this.#activeUserBash.get(active.conversationId) === active) {
        this.#activeUserBash.delete(active.conversationId);
      }
      this.#broadcastToConversation(active.conversationId, {
        type: "bash.status",
        conversationId: active.conversationId,
        active: null,
      });
    }
  }

  async #setConversationTitle(id: ConversationId, title: string): Promise<void> {
    const key = String(id);
    const nextMeta = {
      ...this.#conversationMeta,
      [key]: { ...this.#conversationMeta[key], title },
    };
    await this.ctx.storage.put(CONVERSATION_META_STORAGE_KEY, nextMeta);
    this.#conversationMeta = nextMeta;
  }

  async #requireConversation(id: ConversationId): Promise<Conversation> {
    if (this.#conversationMeta[String(id)]?.deleted) {
      throw new Error(`Conversation ${id} has been deleted`);
    }
    const conversation = await this.#harness.conversation(id, BACKGROUND_CONTEXT);
    if (conversation === undefined) {
      throw new Error(`Conversation ${id} does not exist`);
    }
    return conversation;
  }

  async #sendSessionSnapshot(socket: WebSocket): Promise<void> {
    const payload = await this.#buildSessionSnapshotEvent();
    this.#send(socket, payload);
  }

  async #broadcastSessionSnapshot(): Promise<void> {
    const payload = await this.#buildSessionSnapshotEvent();
    this.#broadcast(payload);
  }

  async #buildSessionSnapshotEvent(): Promise<Extract<ServerEvent, { type: "session.snapshot" }>> {
    const [conversations, envGrants] = await Promise.all([
      this.#sessionSnapshot(),
      this.#listProjectEnvGrantsWithStatus(),
    ]);
    const defaultEnvGrantId = this.#resolveEffectiveDefaultEnvGrantId(
      new Set(envGrants.map((grant) => grant.id)),
    );
    return {
      type: "session.snapshot",
      conversations,
      envGrants,
      defaultEnvGrantId,
      defaultThinkingLevel: this.#settings.defaultThinkingLevel ?? "off",
    };
  }

  async #listProjectEnvGrantsWithStatus(): Promise<readonly ProjectEnvGrantSummary[]> {
    const builtinSandbox = createBuiltinSandboxSummary();
    const projectId = this.#projectId;
    if (projectId === undefined) return [builtinSandbox];
    const rows = await listProjectEnvGrants.run(this.env.DB, { project_id: projectId });
    if (rows.length === 0) return [builtinSandbox];

    const uniqueHostIds = [...new Set(rows.map((row) => row.host_id))];
    const statuses = await Promise.all(
      uniqueHostIds.map(async (hostId) => {
        try {
          const status = await this.env.ENV_RELAYS.getByName(hostId).getStatus();
          return [hostId, status.online] as const;
        } catch {
          return [hostId, false] as const;
        }
      }),
    );
    const onlineByHostId = new Map(statuses);

    return [
      builtinSandbox,
      ...rows.map((row) => ({
        id: row.id,
        hostId: row.host_id,
        alias: row.alias,
        hostName: row.host_name,
        defaultCwd: row.default_cwd,
        grantedBy: row.granted_by,
        grantedByName: row.granted_by_name,
        online: onlineByHostId.get(row.host_id) ?? false,
        ...(row.host_os ? { os: row.host_os } : {}),
        ...(row.host_arch ? { arch: row.host_arch } : {}),
      })),
    ];
  }

  async #scanAllConversations(tx: Tx): Promise<readonly ConversationRecord[]> {
    const records: ConversationRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
      records.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);
    return records;
  }

  #sessionSnapshot(): Promise<readonly ConversationSummary[]> {
    return this.#harness.commit(async (tx) => {
      const allRecords = await this.#scanAllConversations(tx);
      const summaries = resolveTreeTopology(allRecords, this.#conversationMeta).summaries;
      const enriched: ConversationSummary[] = [];
      for (const summary of summaries) {
        const cid = summary.id as ConversationId;
        const [envDoc, agentDoc] = await Promise.all([
          tx.doc(ConversationEnvDoc, cid),
          tx.doc(AgentDoc, cid),
        ]);
        enriched.push({
          ...summary,
          envGrantId: envDoc.grantId ?? BUILTIN_SANDBOX_ENV_ID,
          ...(agentDoc.cwd === undefined ? {} : { envCwd: agentDoc.cwd }),
        });
      }
      return enriched;
    }, BACKGROUND_CONTEXT);
  }

  #buildConversationTree(targetId: ConversationId): Promise<ConversationTreeSnapshot> {
    const viewersByConversation = new Map<number, Set<string>>();
    for (const conn of this.#connections()) {
      const state = connectionState(conn);
      if (state?.conversationId === undefined) continue;
      const set = viewersByConversation.get(state.conversationId);
      if (set) set.add(state.username);
      else viewersByConversation.set(state.conversationId, new Set([state.username]));
    }

    return this.#harness.commit(async (tx) => {
      const allRecords = await this.#scanAllConversations(tx);
      const topology = resolveTreeTopology(allRecords, this.#conversationMeta);
      const targetSummary = topology.summaryById.get(targetId);
      const rootId = targetSummary?.rootId ?? targetId;
      const rootSummary = topology.summaryById.get(rootId);

      const treeSummaries = topology.summaries
        .filter((item) => item.rootId === rootId)
        .toSorted((a, b) => a.id - b.id);

      const forkAtByParent = new Map<number, Set<number>>();
      for (const item of treeSummaries) {
        if (item.id === rootId || item.parent === undefined) continue;
        const set = forkAtByParent.get(item.parent.conversationId);
        if (set) set.add(item.parent.at);
        else forkAtByParent.set(item.parent.conversationId, new Set([item.parent.at]));
      }

      const branches: ConversationTreeBranch[] = [];
      for (const summary of treeSummaries) {
        const cid = summary.id as ConversationId;
        const rawRecord = topology.recordsById.get(summary.id);
        const live = await tx.doc(LiveDoc, cid);
        const isRunning = live.run !== undefined;

        // For root of this tree (including standalone forks), scan all visible entries so the root shows full context.
        // For in-tree child branches, scan only entries strictly after the raw parent fork point (zero overlap!).
        const minEntryId =
          summary.id === rootId || rawRecord?.parent === undefined
            ? undefined
            : ((rawRecord.parent.at + 1) as EntryId);

        const ownEntries: EntryRecord[] = [];
        let cursor: Cursor | undefined;
        do {
          const page = await tx.scanEntries(
            {
              conversationId: cid,
              ...(minEntryId === undefined ? {} : { minEntryId }),
              order: "ascending",
            },
            TREE_ENTRY_SCAN_PAGE,
            cursor,
          );
          for (const entry of page.items) {
            if (summary.id === rootId || entry.conversationId === summary.id) {
              ownEntries.push(entry);
            }
          }
          cursor = page.next;
        } while (cursor !== undefined && ownEntries.length < MAX_TREE_ENTRIES_PER_BRANCH);

        const forkAtSet = forkAtByParent.get(summary.id) ?? new Set<number>();
        const nodes = summarizeEntriesToTreeNodes(summary.id, ownEntries, forkAtSet);
        const viewers = [...(viewersByConversation.get(summary.id) ?? [])];

        branches.push({
          id: summary.id,
          ...(summary.title === undefined ? {} : { title: summary.title }),
          ...(summary.id !== rootId && summary.parent !== undefined
            ? { parent: summary.parent }
            : {}),
          isRunning,
          viewers,
          ownEntryCount: ownEntries.length,
          nodes,
        });
      }

      return {
        rootId,
        ...(rootSummary?.title === undefined ? {} : { rootTitle: rootSummary.title }),
        branches,
      };
    }, BACKGROUND_CONTEXT);
  }

  async #watchConversation(
    socket: WebSocket,
    conversationId: ConversationId,
    options?: {
      readonly afterEntryId?: number;
      readonly windowMin?: number;
    },
  ): Promise<number | undefined> {
    await this.#stopView(socket);
    const state = connectionState(socket);
    if (state === null) return undefined;

    const watchId = (state.watchId ?? 0) + 1;
    setConnectionState(socket, {
      userId: state.userId,
      username: state.username,
      watchId,
    });

    const conversation = await this.#requireConversation(conversationId);
    const window = buildConversationWindow(options);
    const view = await conversation.watch(BACKGROUND_CONTEXT, window);
    this.#views.set(socket, view);

    let lastPersistedEntryId = newestEntryIdFromView(view.value);
    setConnectionState(socket, {
      userId: state.userId,
      username: state.username,
      conversationId,
      watchId,
      ...(lastPersistedEntryId === undefined ? {} : { lastEntryId: lastPersistedEntryId }),
    });

    const projectedView = await projectConversationView(view.value, conversationId, this.#mediaKey);
    if (this.#views.get(socket) !== view) return watchId;

    this.#send(socket, {
      type: "conversation.view",
      conversationId,
      watchId,
      view: projectedView,
    });
    const activeBash = this.#activeUserBash.get(conversationId);
    if (activeBash !== undefined) {
      this.#send(socket, {
        type: "bash.status",
        conversationId,
        active: this.#snapshotActiveUserBash(activeBash),
      });
    }
    view.start(async (call) => {
      if (this.#views.get(socket) !== view || call.kind !== "value") return;
      const latestId = newestEntryIdFromView(call.value);
      if (latestId !== undefined && latestId !== lastPersistedEntryId) {
        lastPersistedEntryId = latestId;
        const current = connectionState(socket);
        if (
          current !== null &&
          current.conversationId === conversationId &&
          current.watchId === watchId
        ) {
          setConnectionState(socket, { ...current, lastEntryId: latestId });
        }
      }
      const projected = await projectOps(call.ops, conversationId, this.#mediaKey);
      if (this.#views.get(socket) !== view) return;
      this.#send(socket, {
        type: "conversation.ops",
        conversationId,
        watchId,
        ops: projected,
      });
    });
    void view.closed.finally(() => {
      if (this.#views.get(socket) === view) this.#views.delete(socket);
    });
    return watchId;
  }

  async #stopView(socket: WebSocket): Promise<void> {
    const view = this.#views.get(socket);
    if (view === undefined) return;
    this.#views.delete(socket);
    await view.stop();
  }

  async #restoreSocketViewIfNeeded(
    socket: WebSocket,
    filterConversationId?: ConversationId,
  ): Promise<void> {
    if (socket.readyState !== WebSocket.OPEN || this.#views.has(socket)) return;
    const attachment = connectionState(socket);
    if (attachment?.conversationId === undefined) return;
    if (filterConversationId !== undefined && attachment.conversationId !== filterConversationId) {
      return;
    }
    if (this.#conversationMeta[String(attachment.conversationId)]?.deleted) return;
    try {
      await this.#watchConversation(
        socket,
        attachment.conversationId as ConversationId,
        attachment.lastEntryId === undefined ? undefined : { afterEntryId: attachment.lastEntryId },
      );
    } catch (error) {
      reportError("Failed to restore conversation view after hibernation", error, {
        conversationId: attachment.conversationId,
      });
    }
  }

  async #ensureViewsRestoredForConversation(
    conversationId: ConversationId,
    activeSocket?: WebSocket,
  ): Promise<void> {
    for (const socket of this.#connections()) {
      if (this.#views.has(socket)) continue;
      const attachment = connectionState(socket);
      if (attachment?.conversationId !== conversationId) continue;
      if (socket === activeSocket) {
        await this.#restoreSocketViewIfNeeded(socket, conversationId);
      } else {
        await this.#connectionOperations.run(socket, () =>
          this.#restoreSocketViewIfNeeded(socket, conversationId),
        );
      }
    }
  }

  async #ensureAllViewsRestored(): Promise<void> {
    for (const socket of this.#connections()) {
      if (this.#views.has(socket)) continue;
      const attachment = connectionState(socket);
      if (attachment?.conversationId === undefined) continue;
      await this.#connectionOperations.run(socket, () => this.#restoreSocketViewIfNeeded(socket));
    }
  }

  #connections(): WebSocket[] {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN);
  }

  #broadcast(event: ServerEvent): void {
    const message = JSON.stringify(event);
    for (const socket of this.#connections()) this.#sendMessage(socket, message);
  }

  #send(socket: WebSocket, event: ServerEvent): void {
    this.#sendMessage(socket, JSON.stringify(event));
  }

  #sendMessage(socket: WebSocket, message: string): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(message);
    } catch {
      try {
        socket.close(1011, "Unexpected send error");
      } catch {
        // Socket may already be closed.
      }
    }
  }

  #flushPendingCleanFetches(): boolean {
    if (this.#pendingCleanFetches.length === 0) return false;
    const batch = this.#pendingCleanFetches.splice(0);
    for (const entry of batch) {
      entry.cleanup();
      if (entry.signal?.aborted) {
        entry.reject(
          entry.signal.reason ?? new DOMException("The operation was aborted.", "AbortError"),
        );
        continue;
      }
      try {
        entry.resolve(
          entry.init === undefined
            ? globalThis.fetch(entry.input)
            : globalThis.fetch(entry.input, entry.init),
        );
      } catch (error) {
        entry.reject(error);
      }
    }
    return true;
  }

  #rejectPendingCleanFetches(error: Error): void {
    const batch = this.#pendingCleanFetches.splice(0);
    for (const entry of batch) {
      entry.cleanup();
      entry.reject(error);
    }
  }

  #arm(wake: Wake): Promise<void> {
    const write = this.#alarmWrites.then(async () => {
      if (this.#pendingCleanFetches.length > 0 || this.#needsResume) {
        await this.ctx.storage.setAlarm(Date.now());
        return;
      }
      const heartbeat = wake.active ? Date.now() + HEARTBEAT_MS : undefined;
      const at =
        heartbeat === undefined || wake.at === undefined
          ? (heartbeat ?? wake.at)
          : Math.min(heartbeat, wake.at);
      if (at === undefined) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(at);
    });
    this.#alarmWrites = write.catch(() => undefined);
    return write;
  }
}
