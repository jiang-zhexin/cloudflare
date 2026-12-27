import { posix, win32 } from "node:path";

import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import { OutputBuffer } from "@earendil-works/chord/output";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { clampThinkingLevel, type MutableModels } from "@earendil-works/pi-ai/models";
import { RemoteCodemodeSandbox } from "@earendil-works/pi-codemode/portable";
import {
  AgentDoc,
  type AgentState,
  configure,
  createRegistry,
  type Conversation,
  type ConversationId,
  type ConversationRecord,
  type Cursor,
  defineDocFamily,
  type EntryId,
  Harness,
  InboxDoc,
  type JsonObject,
  LiveDoc,
  type ModelRef,
  type Registry,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type Tx,
  type Wake,
} from "@earendil-works/pi-durable";
import type { FileSearch } from "@earendil-works/pi-durable/env";
import { createCloudflarePiImages } from "@earendil-works/pi-durable/images/pi-images/cloudflare";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { DurableObject } from "cloudflare:workers";

import {
  isBuiltinToolExposure,
  isBuiltinToolId,
  type BuiltinToolConfig,
  type BuiltinToolId,
} from "@/shared/builtin-tools.ts";
import { type Author, UserBashEntry } from "@/shared/entries.ts";
import {
  BUILTIN_SANDBOX_DEFAULT_CWD,
  BUILTIN_SANDBOX_ENV_ID,
  InvalidClientCommand,
  isScopedModelType,
  isThinkingLevel,
  type AttachmentRef,
  normalizeScopedModelType,
  parseClientCommand,
  type ActiveUserBashState,
  type ClientCommand,
  type ConversationSummary,
  type ConversationTreeBranch,
  type ConversationTreeSnapshot,
  type FileSearchResultPayload,
  type ProjectEnvGrantSummary,
  type ScopedModelRef,
  type ScopedModelType,
  type ServerEvent,
  type ThinkingLevel,
  type UserBashEntryData,
} from "@/shared/protocol.ts";

import getProjectEnvGrant from "../sql/get_project_env_grant.sql";
import listProjectEnvGrants from "../sql/list_project_env_grants.sql";
import { createChatHarnessOptions, type ProjectAgentSettings } from "./agent/chat.ts";
import { startCompaction } from "./agent/compaction.ts";
import {
  collectCascadeDeleteIds,
  createConversationTreeBuilder,
  resolveTreeTopology,
  type ConversationMetaEntry,
} from "./agent/tree.ts";
import { ConversationFeed } from "./conversation-feed.ts";
import {
  createBuiltinSandboxSummary,
  isBuiltinSandboxEnvId,
  POWERSHELL_TOOL_EXTENSION_NAME,
  ProjectEnvManager,
  type createProjectPowerShellToolExtension,
} from "./env/client.ts";
import { generateOpaqueToken, timingSafeEqualHex } from "./env/crypto.ts";
import {
  ConversationEnvDoc,
  moveConversation,
  recordMove,
  assertRevision,
} from "./env/location.ts";
import { INTERNAL_ENV_CHANNEL_ID_HEADER } from "./env/relay.ts";
import { attributedInput, requestKey, saveReturns, takeReturn, withdraw } from "./inputs.ts";
import { ProjectMcpManager } from "./mcp.ts";
import { EnvMcpManager } from "./mcp/env.ts";
import { expandAttachments, fileReference } from "./media/attachments.ts";
import { SHARED_FILE_STREAM_CHUNK_BYTES, SHARED_FILE_OPEN_TIMEOUT_MS } from "./media/core.ts";
import {
  buildSharedFileStoredName,
  extractEntryImage,
  extractUserInputImage,
  importMediaSecretKey,
  isValidShareFilename,
  mimeTypeForFilename,
  createViewProjector,
  projectEntryRecord,
  SHARE_DIR_SEGMENTS,
  SHARE_HASH_HEX_LENGTH,
  signEntryImageToken,
  signInboxImageToken,
  signSharedFileToken,
  type ExtractedImageBinary,
} from "./media/core.ts";
import { uploadAttachment, type UploadEnvFileOptions } from "./media/upload.ts";
import { ProjectView, type ProjectChange } from "./project-view.ts";
import { D1ProjectCredentialStore, D1ProjectModelsStore } from "./providers/credentials.ts";
import {
  createProjectModels,
  createRegisteredProvider,
  createScopedProjectModels,
  isSupportedProviderId,
  maxPromptImages,
  serializeProviderCatalogEntry,
  type ProviderCatalogEntry,
} from "./providers/registry.ts";
import { KeyedSerialQueue } from "./serial.ts";
import {
  buildProjectBuiltinExtensions,
  normalizeBuiltinToolOverrides,
  resolveAllBuiltinToolSettings,
} from "./tools/index.ts";
import type { ScheduleRunnerTaskType } from "./tools/schedule/index.ts";

export const INTERNAL_PROJECT_ID_HEADER = "x-pi-project-id";
export const INTERNAL_USER_ID_HEADER = "x-pi-user-id";
export const INTERNAL_USER_NAME_HEADER = "x-pi-user-name";

const PROJECT_ID_STORAGE_KEY = "app:project-id";
const SETTINGS_STORAGE_KEY = "app:settings";
const CONVERSATION_META_STORAGE_KEY = "app:conversation-meta";
const MEDIA_SECRET_STORAGE_KEY = "app:media-secret";
const HEARTBEAT_MS = 60_000;
const CODEMODE_TIMEOUT_MS = 60_000;
const CONVERSATION_PAGE_SIZE = 100;
const DYNAMIC_CATALOG_TTL_MS = 15 * 60 * 1000;
const FILE_SEARCH_IDLE_TTL_MS = 45_000;
const FILE_SEARCH_TIMEOUT_MS = 4_000;
const FILE_SEARCH_DEFAULT_LIMIT = 20;
const FILE_SEARCH_DEFER_DIRS = ["node_modules", ".next", "dist", "target", ".venv", "__pycache__"];

const SHARED_FILE_CHUNK_TIMEOUT_MS = 30_000;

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
  started?: boolean;
  sourceId?: ConversationId;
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
  readonly type?: ScopedModelType;
}

export interface ProjectSettingsPatch {
  readonly defaultModel?: ModelRef | null;
  readonly defaultThinkingLevel?: ThinkingLevel | null;
  readonly enabledModels?: readonly ScopedModelRefPatch[] | null;
  readonly builtinTools?: Readonly<Record<string, BuiltinToolConfig>> | null;
  readonly defaultEnvGrantId?: string;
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
    (state.watchId === undefined ||
      (typeof state.watchId === "number" &&
        Number.isSafeInteger(state.watchId) &&
        state.watchId >= 0))
  );
};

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

function hasAgentExtension(extensions: AgentState["extensions"], name: string): boolean {
  if (extensions === undefined) return false;
  if (Array.isArray(extensions)) return extensions.includes(name);
  return extensions.add?.includes(name) === true && extensions.remove?.includes(name) !== true;
}

export class ProjectSession extends DurableObject<Env> {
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
  #mcpClients!: ProjectMcpManager;
  #envMcp!: EnvMcpManager;
  #envManager!: ProjectEnvManager;
  #powershellToolExtension!: ReturnType<typeof createProjectPowerShellToolExtension>;
  #scheduleRunnerTask!: ScheduleRunnerTaskType;
  #mediaKey!: CryptoKey;
  readonly #installedBuiltinExtensions = new Set<string>();
  #projectId: string | undefined;
  #settings: ProjectAgentSettings = {};
  #conversationMeta: Record<string, ConversationMetaEntry> = {};
  #needsResume = false;
  readonly #feeds = new Map<ConversationId, ConversationFeed>();
  readonly #projectQueue = new KeyedSerialQueue<"project">();
  readonly #projectView = new ProjectView();
  readonly #connectionOperations = new KeyedSerialQueue<WebSocket>();
  readonly #admissions = new KeyedSerialQueue<ConversationId>();
  readonly #images = createCloudflarePiImages();
  readonly #fileSearches = new Map<string, CachedFileSearch>();
  readonly #activeUserBash = new Map<ConversationId, ActiveUserBash>();
  #alarmWrites: Promise<void> = Promise.resolve();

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

    const normalizedSettings: ProjectAgentSettings = {
      defaultModel: cleanedDefaultModel,
      defaultThinkingLevel: cleanedDefaultThinkingLevel,
      enabledModels: cleanedEnabledModels,
      builtinTools: cleanedBuiltinTools,
      defaultEnvGrantId: settings?.defaultEnvGrantId,
    };
    if (settingsChanged) {
      await this.ctx.storage.put(SETTINGS_STORAGE_KEY, normalizedSettings);
    }
    this.#settings = normalizedSettings;
    this.#registry = createRegistry();
    this.#envManager = new ProjectEnvManager(this.env, () => this.#projectId);
    this.#envMcp = new EnvMcpManager(this.#registry, this.#envManager, () => this.#harness);
    this.#mcpClients = new ProjectMcpManager(this.env, this.#registry, () =>
      this.#envMcp.refreshNamespaces(),
    );
    const sandbox = new RemoteCodemodeSandbox({
      timeoutMs: CODEMODE_TIMEOUT_MS,
      remote: () => this.env.CODEMODE_SANDBOX.getByName(crypto.randomUUID()),
    });
    this.#sandbox = sandbox;

    const storage = await openDurableObjectSqliteStorage(this.ctx.storage);
    let harness: Harness;
    try {
      const scopedModels = createScopedProjectModels(this.#models, (type, provider, modelId) =>
        isModelIncluded({ provider, modelId, type }, this.#settings.enabledModels),
      );
      const { harnessOptions, powershellToolExtension, scheduleRunnerTask } =
        createChatHarnessOptions({
          images: this.#images,
          models: scopedModels,
          sandbox,
          registry: this.#registry,
          getSettings: () => this.#settings,
          resolveEnv: (target, context) => this.#envManager.resolveEnvForTarget(target, context),
          getEnvMeta: (env) => this.#envManager.getResolvedEnvMeta(env),
          envMcp: this.#envMcp,
          harness: () => this.#harness,
        });
      this.#powershellToolExtension = powershellToolExtension;
      this.#scheduleRunnerTask = scheduleRunnerTask;
      this.#syncBuiltinExtensions();
      await this.#mcpClients.reconcile(this.#projectId);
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
      await this.#mcpClients.close();
      this.#envManager.closeAll();
      throw error;
    }

    void harness.closed.then((end) => {
      void sandbox.close().catch(() => undefined);
      void this.#mcpClients.close().catch(() => undefined);
      this.#envMcp.close();
      this.#envManager.closeAll();
      if (end.kind === "failed") this.ctx.abort("Harness failed");
    });

    try {
      this.#harness = harness;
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

  async #ensureProjectId(projectId: string): Promise<void> {
    if (this.#projectId === projectId) return;
    await this.ctx.storage.put(PROJECT_ID_STORAGE_KEY, projectId);
    this.#projectId = projectId;
    await Promise.all([
      this.#restoreDynamicCatalogsFromCache(),
      this.#mcpClients.reconcile(projectId),
    ]);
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
    const fresh = createRegisteredProvider(providerId);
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
      media: {
        getProjectId: () => this.#projectId,
        mediaKey: this.#mediaKey,
        getEnvMeta: (env) => this.#envManager.getResolvedEnvMeta(env),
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
    await this.#mcpClients.reconcile(projectId);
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
        const { defaultEnvGrantId: _removed, ...nextSettings } = this.#settings;
        await this.ctx.storage.put(SETTINGS_STORAGE_KEY, nextSettings);
        this.#settings = nextSettings;
      }
    }
    await this.#publishProject("environments");
  }

  #resolveEffectiveDefaultEnvGrantId(availableGrantIds?: ReadonlySet<string>): string {
    const stored = this.#settings.defaultEnvGrantId;
    if (stored === undefined) {
      return BUILTIN_SANDBOX_ENV_ID;
    }
    if (availableGrantIds === undefined || availableGrantIds.has(stored)) {
      return stored;
    }
    return BUILTIN_SANDBOX_ENV_ID;
  }

  async #resolveLocation(grantId: string, cwd?: string | null) {
    const context = withAbortSignal(
      AbortSignal.timeout(SHARED_FILE_OPEN_TIMEOUT_MS),
      BACKGROUND_CONTEXT,
    );
    const target = await this.#envManager.resolveDetailedEnvByGrant(
      grantId,
      cwd?.trim() || undefined,
      context,
    );
    // Keep the built-in sandbox lazy until a custom location needs validation.
    if (isBuiltinSandboxEnvId(grantId) && target.cwd === BUILTIN_SANDBOX_DEFAULT_CWD)
      return { id: grantId, cwd: target.cwd, hasPowerShell: false };
    const placed = await target.env.canonicalPath(target.cwd, context);
    if (!placed.ok) throw new Error("工作目录不存在或不可访问。");
    const info = await target.env.fileInfo(placed.value, context);
    if (!info.ok || info.value.kind !== "directory") throw new Error("请选择有效的工作目录。");
    return { id: grantId, cwd: placed.value, hasPowerShell: target.remoteInfo.os === "windows" };
  }

  async getSettings(projectId?: string): Promise<ProjectSettingsSnapshot> {
    if (projectId !== undefined) await this.#ensureProjectId(projectId);
    return {
      ...this.#settings,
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
      defaultModel: nextDefaultModel,
      defaultThinkingLevel: nextDefaultThinkingLevel,
      enabledModels: nextEnabledModels,
      builtinTools: nextBuiltinTools,
      defaultEnvGrantId: nextDefaultEnvGrantId,
    };

    await this.ctx.storage.put(SETTINGS_STORAGE_KEY, nextSettings);
    this.#settings = nextSettings;
    if (builtinToolsChanged) {
      this.#syncBuiltinExtensions();
    }
    if (defaultEnvChanged || defaultThinkingChanged) {
      await this.#publishProject("defaults");
    }

    // If root conversation already exists with no model configured yet, apply the newly set default model.
    if (nextDefaultModel !== undefined) {
      await this.#restoreViews(ROOT_CONVERSATION_ID);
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
        submission.conversationId === conversationId &&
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

  async uploadEnvFile(options: UploadEnvFileOptions, body: ReadableStream<Uint8Array>) {
    await this.#ensureProjectId(options.projectId);
    return uploadAttachment(
      (grantId, ctx) => this.#envManager.resolveDetailedEnvByGrant(grantId, undefined, ctx),
      this.#mediaKey,
      options,
      body,
    );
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
    this.#envMcp.close();
    this.#envManager.closeAll();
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
    setConnectionState(server, {
      userId,
      username,
    });

    try {
      await this.#publishProject("connect", server);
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
    const wake = this.#harness.wake();
    const wakeDue = wake.at !== undefined && wake.at <= Date.now();
    const hasWork = this.#needsResume || wake.active || wakeDue;
    if (!hasWork) {
      await this.#arm(wake);
      return;
    }

    await this.#restoreViews();
    if (this.#needsResume) await this.#envMcp.restore();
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

  async #prepareInput(
    author: Author,
    text: string,
    attachments: AttachmentRef[],
    model?: ModelRef,
  ) {
    if (!attachments.length) return attributedInput(author, text, []);
    const resolved = model && this.#models.getModel(model.provider, model.modelId);
    const expansion = await expandAttachments(
      attachments,
      this.#mediaKey,
      resolved,
      this.#images,
      async (grantId, ctx) =>
        (await this.#envManager.resolveDetailedEnvByGrant(grantId, undefined, ctx)).env,
    );
    const limit = maxPromptImages(resolved?.inputLimits?.images);
    if (limit !== undefined && expansion.images.length > limit)
      throw new Error(`当前模型最多支持${limit}张图片，请减少图片数量或切换模型。`);
    return attributedInput(author, text, attachments, expansion);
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

  async #createRoot(input: Extract<ClientCommand, { type: "prompt.submit" | "bash.exec" }>) {
    if (input.model !== undefined) {
      this.#assertAllowedModel(input.model);
    }
    const effectiveModel = input.model ?? this.#settings.defaultModel;

    const requestedGrantId = input.envGrantId ?? this.#resolveEffectiveDefaultEnvGrantId();
    const resolvedEnvGrant = await this.#resolveLocation(requestedGrantId, input.envCwd);
    const { cwd: resolvedCwd, hasPowerShell: resolvedPowerShell } = resolvedEnvGrant;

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
        model: input.model,
        thinkingLevel:
          input.model === undefined && input.thinkingLevel === undefined
            ? undefined
            : clampedThinking,
        extensions: resolvedPowerShell ? { add: [this.#powershellToolExtension] } : undefined,
        cwd: resolvedCwd,
      });
      const envDoc = await tx.doc(ConversationEnvDoc, conv.id);
      envDoc.grantId = resolvedEnvGrant.id;
      doc.receipt = {
        command: input.type,
        conversationId: conv.id,
      };
      return { conversationId: conv.id, created: true };
    }, BACKGROUND_CONTEXT);
    return {
      created: result.created,
      conversation: await this.#requireConversation(result.conversationId),
    };
  }

  async #binding(id: ConversationId) {
    const bound = await this.#harness.commit(async (tx) => {
      const env = await tx.doc(ConversationEnvDoc, id);
      const agent = await tx.doc(AgentDoc, id);
      return {
        grantId: env.grantId ?? BUILTIN_SANDBOX_ENV_ID,
        cwd: agent.cwd,
        hasPowerShell: hasAgentExtension(agent.extensions, POWERSHELL_TOOL_EXTENSION_NAME),
      };
    }, BACKGROUND_CONTEXT);
    if (isBuiltinSandboxEnvId(bound.grantId))
      return { ...bound, cwd: bound.cwd ?? BUILTIN_SANDBOX_DEFAULT_CWD, grant: undefined };
    const projectId = this.#projectId;
    const grant =
      projectId === undefined
        ? null
        : await getProjectEnvGrant.run(this.env.DB, {
            id: bound.grantId,
            project_id: projectId,
          });
    if (grant === null) {
      throw new Error("该对话绑定的执行环境已被撤销，请切换或分叉至其他环境。");
    }
    return { ...bound, cwd: bound.cwd ?? grant.default_cwd, grant };
  }

  async #submitPromptInternal(
    author: Author,
    input: Extract<ClientCommand, { type: "prompt.submit" }>,
  ): Promise<{
    readonly conversationId: ConversationId;
    readonly created: boolean;
    readonly submissionId: SubmissionId;
  }> {
    const attachments = input.attachments ?? [];
    const text = input.content ?? "";
    const model =
      input.conversationId === undefined
        ? (input.model ?? this.#settings.defaultModel)
        : attachments.length
          ? await this.#resolveConversationEffectiveModel(input.conversationId as ConversationId)
          : undefined;
    const prepared = await this.#prepareInput(author, text, attachments, model);

    const { conversation, created } =
      input.conversationId === undefined
        ? await this.#createRoot(input)
        : {
            conversation: await this.#requireConversation(input.conversationId as ConversationId),
            created: false,
          };

    const submit = async () => {
      if (!created) {
        const bound = await this.#binding(conversation.id);
        if (bound.grant) {
          const hostOs = await this.#envManager.resolveHostOsForGrant(bound.grant);
          if (hostOs !== undefined) {
            const wantPowerShell = hostOs === "windows";
            if (wantPowerShell !== bound.hasPowerShell) {
              await this.#harness.commit(async (tx) => {
                await configure(tx, conversation.id, {
                  extensions: wantPowerShell ? { add: [this.#powershellToolExtension] } : null,
                });
              }, BACKGROUND_CONTEXT);
            }
          }
        }
      }
      if (created) {
        const chars = [...(text.trim() || attachments[0]?.filename || "").replace(/\s+/g, " ")];
        if (chars.length > 0) {
          const title =
            chars.length > 20 ? `${chars.slice(0, 20).join("").trimEnd()}…` : chars.join("");
          await this.#setConversationTitle(conversation.id, title);
        }
        await this.#publishProject("topology");
      }

      await this.#arm({ ...this.#harness.wake(), active: true });
      const submission = await conversation.submit(
        {
          type: "input",
          ...prepared,
          requestId: input.requestId,
          whenBusy: input.whenBusy,
        },
        BACKGROUND_CONTEXT,
      );

      return { conversationId: conversation.id, created, submissionId: submission.id };
    };
    return input.conversationId === undefined ? this.#admitNew(conversation.id, submit) : submit();
  }

  // Publication makes a new conversation addressable by other sockets before its initial input is placed.
  #admitNew<T>(id: ConversationId, operation: () => Promise<T>) {
    return this.#admissions.run(id, async () => {
      const env = await this.#harness.snapshot(ConversationEnvDoc, id, BACKGROUND_CONTEXT);
      assertRevision(env?.revision, 0);
      return operation();
    });
  }

  async #forkConversationInternal(
    author: Author,
    sourceId: ConversationId,
    input: Extract<ClientCommand, { type: "conversation.fork" }>,
  ): Promise<{
    readonly conversationId: ConversationId;
    readonly created: boolean;
    readonly submissionId?: SubmissionId;
  }> {
    await this.#requireConversation(sourceId);
    // An explicit destination also permits recovery from a revoked source.
    if (!input.envGrantId) await this.#binding(sourceId);
    const initialText = input.initialPrompt ?? "";
    const attachments = input.attachments ?? [];
    const prepared =
      initialText || attachments.length
        ? await this.#prepareInput(
            author,
            initialText,
            attachments,
            await this.#resolveConversationEffectiveModel(sourceId),
          )
        : undefined;
    const target = input.envGrantId
      ? await this.#resolveLocation(input.envGrantId, input.envCwd)
      : undefined;

    const names = target ? await this.#environmentNames() : [];
    const forkResult = await this.#harness.commit(async (tx) => {
      const receiptDoc = await tx.doc(ConversationCommandReceipts, input.requestId, null);
      if (receiptDoc.receipt !== undefined) {
        if (receiptDoc.receipt.sourceId !== sourceId) throw new Error("分叉请求与原对话不匹配。");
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
      const previous = { id: sourceEnv.grantId ?? BUILTIN_SANDBOX_ENV_ID, cwd: sourceAgent.cwd };
      const location = target ?? {
        ...previous,
        hasPowerShell: hasAgentExtension(sourceAgent.extensions, POWERSHELL_TOOL_EXTENSION_NAME),
      };
      const forkedRecord =
        targetAt === undefined
          ? await tx.createConversation({ ownership: { kind: "ownerless" } })
          : await tx.forkConversation(targetParentId, targetAt, {
              ownership: { kind: "ownerless" },
            });
      // The visible fork point may be owned by an ancestor on a different machine.
      const forkedEnv = await tx.doc(ConversationEnvDoc, forkedRecord.id);
      forkedEnv.grantId = location.id;
      forkedEnv.revision = 0;
      await configure(tx, forkedRecord.id, {
        model: sourceAgent.model,
        thinkingLevel: sourceAgent.thinkingLevel,
        extensions: location.hasPowerShell ? { add: [this.#powershellToolExtension] } : null,
        cwd: location.cwd ?? null,
      });
      if (targetAt !== undefined && target)
        await recordMove(tx, forkedRecord.id, author, previous, target, names);

      receiptDoc.receipt = {
        command: "conversation.fork",
        sourceId,
        conversationId: forkedRecord.id,
      };

      return {
        conversationId: forkedRecord.id,
        created: true,
        inheritedTitle: rootMetaTitle,
        isStandalone: input.mode === "fork" || targetAt === undefined,
      };
    }, BACKGROUND_CONTEXT);

    return this.#admitNew(forkResult.conversationId, async () => {
      if (forkResult.created) {
        const key = String(forkResult.conversationId);
        const nextEntry: ConversationMetaEntry = {
          ...this.#conversationMeta[key],
          ...(forkResult.isStandalone ? { standalone: true } : {}),
          ...(input.title !== undefined
            ? { title: input.title }
            : forkResult.isStandalone && forkResult.inheritedTitle !== undefined
              ? { title: `${forkResult.inheritedTitle}（分支）` }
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
        await this.#publishProject("topology");
      }

      let submissionId: SubmissionId | undefined;
      if (prepared) {
        const forkedConversation = await this.#requireConversation(forkResult.conversationId);
        await this.#arm({ ...this.#harness.wake(), active: true });
        const submission = await forkedConversation.submit(
          {
            type: "input",
            ...prepared,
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
        submissionId,
      };
    });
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

  async #processMessage(socket: WebSocket, message: WSMessage): Promise<void> {
    if (typeof message !== "string") {
      this.#send(socket, {
        type: "error",
        error: { code: "invalid_message", message: "Binary messages are not supported" },
      });
      socket.close(1002, "Binary protocol frame");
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
      // Only serialize admission, never wait for the lifetime of a run.
      const id =
        "conversationId" in command
          ? (command.conversationId as ConversationId | undefined)
          : undefined;
      if (
        id !== undefined &&
        (command.type === "conversation.compact" ||
          command.type === "conversation.model" ||
          command.type === "conversation.env" ||
          command.type === "prompt.submit" ||
          command.type === "conversation.fork" ||
          command.type === "bash.exec")
      ) {
        await this.#admissions.run(id, async () => {
          if (command.type !== "conversation.compact" && command.type !== "conversation.model") {
            const env = await this.#harness.snapshot(ConversationEnvDoc, id, BACKGROUND_CONTEXT);
            assertRevision(env?.revision, command.envRevision);
          }
          await this.#handleCommand(socket, command);
        });
      } else await this.#handleCommand(socket, command);
    } catch (error) {
      reportError("Session command failed", error, { command: command.type });
      this.#sendCommandError(socket, command, error);
    }
  }

  #sendCommandError(socket: WebSocket, command: ClientCommand, error: unknown) {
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

  async #handleCommand(socket: WebSocket, command: ClientCommand): Promise<void> {
    const connection = connectionState(socket);
    if (!connection) throw new Error("Session closed");
    const author = { id: connection.userId, name: connection.username };
    const requestId = requestKey(author.id, command);
    switch (command.type) {
      case "conversation.open": {
        await this.#requireConversation(command.conversationId as ConversationId);
        const watchId = await this.#watchConversation(
          socket,
          command.conversationId as ConversationId,
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: command.conversationId,
          watchId,
        });
        return;
      }

      case "conversation.detach": {
        await this.#stopView(socket);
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
        await this.#publishProject({ id: conversation.id, patch: { title: command.title } });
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
          this.#envMcp.forget(cid);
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

        for (const conn of this.#connections()) {
          const connState = connectionState(conn);
          if (connState?.conversationId !== undefined && deletedSet.has(connState.conversationId)) {
            const deletedId = connState.conversationId;
            await this.#stopView(conn);
            this.#send(conn, { type: "conversation.deleted", conversationId: deletedId });
          }
        }
        await this.#publishProject("topology");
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
        const forkResult = await this.#forkConversationInternal(
          author,
          command.conversationId as ConversationId,
          { ...command, requestId },
        );
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: forkResult.conversationId,
          submissionId: forkResult.submissionId,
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
            minEntryId: command.minEntryId as EntryId | undefined,
            maxEntryId: command.maxEntryId as EntryId | undefined,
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
            next: page.next,
          },
        });
        return;
      }

      case "prompt.submit": {
        if (command.conversationId !== undefined) {
          await this.#restoreViews(command.conversationId as ConversationId);
        }
        const result = await this.#submitPromptInternal(author, { ...command, requestId });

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
        await this.#restoreViews(id);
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
        await this.#restoreViews(id);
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
        await this.#restoreViews(id);

        const target = await this.#resolveLocation(command.envGrantId, command.envCwd);
        const names = await this.#environmentNames();
        const revision = await this.#harness.commit(
          (tx) =>
            moveConversation(tx, id, {
              target,
              revision: command.envRevision,
              bash: this.#activeUserBash.has(id),
              powerShell: target.hasPowerShell ? this.#powershellToolExtension : undefined,
              author,
              names,
            }),
          BACKGROUND_CONTEXT,
        );
        this.#envMcp.forget(id);
        await this.#publishProject({
          id,
          patch: { envGrantId: target.id, envCwd: target.cwd, envRevision: revision },
        });
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: id,
        });
        return;
      }

      case "conversation.takeReturn": {
        const cid = command.conversationId as ConversationId;
        await this.#requireConversation(cid);
        const returned = await takeReturn(this.#harness, cid, author.id);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          returned,
        });
        return;
      }
      case "conversation.withdraw":
      case "conversation.abort": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        await this.#restoreViews(conversation.id);
        const cid = conversation.id;
        const owners =
          command.type === "conversation.withdraw"
            ? await withdraw(this.#harness, cid, author.id, command.submissionId as SubmissionId)
            : await saveReturns(
                this.#harness,
                cid,
                (await conversation.abort(BACKGROUND_CONTEXT)).withdrawn,
              );
        for (const peer of this.#connections()) {
          const state = connectionState(peer);
          if (state?.conversationId === cid && owners.has(state.userId))
            this.#send(peer, { type: "returns.available", conversationId: cid });
        }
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
        await this.#restoreViews(conversation.id);

        const { completion } = await startCompaction(this.#harness, conversation);
        this.ctx.waitUntil(
          completion.then(
            () =>
              this.#send(socket, {
                type: "command.result",
                command: command.type,
                requestId: command.requestId,
                ok: true,
                conversationId: conversation.id,
              }),
            (error: unknown) => this.#sendCommandError(socket, command, error),
          ),
        );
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
        if (command.conversationId !== undefined) {
          await this.#restoreViews(command.conversationId as ConversationId);
        }
        const started = await this.#startUserBash(author.name, { ...command, requestId });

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
    // FileSearch paths are relative to the indexed cwd with '/' separators on every OS.
    const paths = resolved.remoteInfo.separator === "\\" ? win32 : posix;
    return {
      matches: await Promise.all(
        result.value.matches.map(async ({ path, dir, marks }) => ({
          path,
          dir,
          marks,
          attachment: dir
            ? undefined
            : await fileReference(
                this.#mediaKey,
                resolved.grantId,
                paths.join(resolved.cwd, path),
                path,
              ),
        })),
      ),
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
      droppedLines: snapshot.droppedLines > 0 ? snapshot.droppedLines : undefined,
      droppedBytes: snapshot.droppedBytes > 0 ? snapshot.droppedBytes : undefined,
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
    const { conversation, created } =
      command.conversationId === undefined
        ? await this.#createRoot(command)
        : {
            conversation: await this.#requireConversation(command.conversationId as ConversationId),
            created: false,
          };
    const start = async () => {
      const { grantId, cwd: initialCwd } = await this.#binding(conversation.id);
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
        await this.#publishProject("topology");
      }

      // Reserve before invoking an external side effect. A lost acknowledgment must not run it twice.
      const reserved = await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(ConversationCommandReceipts, command.requestId, null);
        if (doc.receipt?.started) return false;
        doc.receipt = { command: "bash.exec", conversationId: conversation.id, started: true };
        return true;
      }, BACKGROUND_CONTEXT);
      if (!reserved) throw new Error("命令已提交，请核对执行结果。");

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
    };
    return command.conversationId === undefined ? this.#admitNew(conversation.id, start) : start();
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
          exitCode,
          cancelled: cancelled || undefined,
          truncated: truncated || undefined,
          fullOutputPath,
          error: errorMessage,
          excludeFromContext: active.excludeFromContext,
          username: active.username,
          cwd: active.cwd,
          at: completedAt,
          durationMs: Math.max(0, completedAt - active.startedAt),
        };
        await this.#restoreViews(active.conversationId);
        await conversation.submit(
          {
            type: "write",
            requestId: `bash:${active.requestId}`,
            entry: {
              kind: UserBashEntry.kind,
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

  #publishProject(change: ProjectChange, joining?: WebSocket) {
    return this.#projectQueue.run("project", async () => {
      const sockets = this.#connections();
      if (!sockets.length) {
        this.#projectView.reset();
        return;
      }
      const update = await this.#projectView.update(change, {
        conversations: () => this.#sessionSnapshot(),
        environments: () => this.#listProjectEnvGrantsWithStatus(),
        defaults: (grants) => ({
          defaultEnvGrantId: this.#resolveEffectiveDefaultEnvGrantId(
            new Set(grants.map((g) => g.id)),
          ),
          defaultThinkingLevel: this.#settings.defaultThinkingLevel ?? "off",
        }),
      });
      if (joining) return this.#send(joining, update);
      if (update.type === "session.ops" && !update.ops.length) return;
      const message = JSON.stringify(update);
      for (const socket of sockets) this.#sendMessage(socket, message);
    });
  }

  async #environmentNames() {
    // A hibernated socket can resume without a project snapshot. Names need no host status probes.
    return (
      this.#projectView.envGrants ??
      (this.#projectId
        ? await listProjectEnvGrants.run(this.env.DB, { project_id: this.#projectId })
        : [])
    );
  }

  async #listProjectEnvGrantsWithStatus(): Promise<readonly ProjectEnvGrantSummary[]> {
    const builtinSandbox = createBuiltinSandboxSummary();
    const projectId = this.#projectId;
    if (projectId === undefined) return [builtinSandbox];
    const rows = await listProjectEnvGrants.run(this.env.DB, { project_id: projectId });
    if (rows.length === 0) return [builtinSandbox];

    const agentHostIds = [
      ...new Set(rows.filter((row) => row.host_kind !== "ssh").map((row) => row.host_id)),
    ];
    const statuses = await Promise.all(
      agentHostIds.map(async (hostId) => {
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
      ...rows.map((row) => {
        const kind: "agent" | "ssh" = row.host_kind === "ssh" ? "ssh" : "agent";
        return {
          id: row.id,
          hostId: row.host_id,
          alias: row.alias,
          hostName: row.host_name,
          defaultCwd: row.default_cwd,
          grantedBy: row.granted_by,
          grantedByName: row.granted_by_name,
          kind,
          online: kind === "ssh" ? true : (onlineByHostId.get(row.host_id) ?? false),
          os: row.host_os || undefined,
          arch: row.host_arch || undefined,
        };
      }),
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
          envRevision: envDoc.revision ?? 0,
          envCwd: agentDoc.cwd,
        });
      }
      return enriched;
    }, BACKGROUND_CONTEXT);
  }

  async #buildConversationTree(targetId: ConversationId): Promise<ConversationTreeSnapshot> {
    const names = await this.#environmentNames();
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

        // Batch as in #scanAllConversations, but retain only the turn summaries between pages.
        const builder = createConversationTreeBuilder(
          summary.id,
          forkAtByParent.get(summary.id),
          names,
        );
        let cursor: Cursor | undefined;
        do {
          const page = await tx.scanEntries(
            {
              conversationId: cid,
              minEntryId,
              order: "ascending",
            },
            CONVERSATION_PAGE_SIZE,
            cursor,
          );
          for (const entry of page.items) {
            if (summary.id === rootId || entry.conversationId === summary.id) {
              builder.append(entry);
            }
          }
          cursor = page.next;
        } while (cursor !== undefined);
        const viewers = [...(viewersByConversation.get(summary.id) ?? [])];

        branches.push({
          id: summary.id,
          title: summary.title,
          parent: summary.id === rootId ? undefined : summary.parent,
          isRunning,
          viewers,
          ...builder.finish(),
        });
      }

      return {
        rootId,
        rootTitle: rootSummary?.title,
        branches,
      };
    }, BACKGROUND_CONTEXT);
  }

  async #watchConversation(socket: WebSocket, conversationId: ConversationId) {
    const state = connectionState(socket);
    if (!state || socket.readyState !== WebSocket.OPEN) return;
    const watchId = (state.watchId ?? 0) + 1;
    const leaving = state.conversationId !== conversationId ? this.#stopView(socket) : undefined;
    setConnectionState(socket, { ...state, conversationId, watchId });
    let feed = this.#feeds.get(conversationId);
    if (!feed) {
      feed = new ConversationFeed(
        this.#requireConversation(conversationId),
        createViewProjector(conversationId, this.#mediaKey),
      );
      this.#feeds.set(conversationId, feed);
    }
    try {
      await Promise.all([
        leaving,
        feed.subscribe(socket, watchId, (event) => this.#send(socket, event)),
      ]);
    } catch (error) {
      if (connectionState(socket)?.watchId === watchId) {
        await this.#stopView(socket);
        socket.close(1011, "Conversation feed failed");
      }
      throw error;
    }
    const current = connectionState(socket);
    if (current?.watchId !== watchId || current.conversationId !== conversationId) return;
    const active = this.#activeUserBash.get(conversationId);
    if (active)
      this.#send(socket, {
        type: "bash.status",
        conversationId,
        active: this.#snapshotActiveUserBash(active),
      });
    return watchId;
  }

  async #stopView(socket: WebSocket) {
    const state = connectionState(socket);
    if (!state || state.conversationId === undefined) return;
    const id = state.conversationId as ConversationId;
    if (socket.readyState === WebSocket.OPEN)
      setConnectionState(socket, { ...state, conversationId: undefined });
    const feed = this.#feeds.get(id);
    if (!feed) return;
    feed.remove(socket);
    if (!feed.size) {
      this.#feeds.delete(id);
      await feed.stop();
    }
  }

  // Register before awaiting. Concurrent restores join the pending baseline instead
  // of waiting for one another's per-socket command queues.
  async #restoreViews(filter?: ConversationId) {
    const pending: Promise<unknown>[] = [];
    for (const socket of this.#connections()) {
      const id = connectionState(socket)?.conversationId as ConversationId | undefined;
      if (
        id === undefined ||
        (filter !== undefined && id !== filter) ||
        this.#conversationMeta[id]?.deleted
      )
        continue;
      const ready = this.#feeds.get(id)?.pending(socket) ?? this.#watchConversation(socket, id);
      pending.push(
        ready.catch((error) =>
          reportError("Failed to restore conversation feed", error, { conversationId: id }),
        ),
      );
    }
    await Promise.all(pending);
  }

  #connections(): WebSocket[] {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN);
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

  #arm(wake: Wake): Promise<void> {
    this.#mcpClients.setActive(wake.active);
    const write = this.#alarmWrites.then(async () => {
      if (this.#needsResume) {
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
