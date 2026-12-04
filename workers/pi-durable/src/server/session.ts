import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent, ModelThinkingLevel, TextContent } from "@earendil-works/pi-ai";
import { clampThinkingLevel, type MutableModels } from "@earendil-works/pi-ai/models";
import { RemoteCodemodeSandbox } from "@earendil-works/pi-codemode/portable";
import {
  AgentDoc,
  configure,
  createRegistry,
  type Conversation,
  type ConversationId,
  type ConversationRecord,
  type ConversationView,
  type Cursor,
  defineDocFamily,
  type EntryId,
  type EntryRecord,
  type Extension,
  Harness,
  LiveDoc,
  type ModelRef,
  type Registry,
  ROOT_CONVERSATION_ID,
  type Tx,
  type UserInput,
  type Wake,
  type WatchHandle,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { DurableObject } from "cloudflare:workers";

import {
  InvalidClientCommand,
  MAX_CLIENT_FRAME_CHARACTERS,
  parseClientCommand,
  type ClientCommand,
  type ConversationSummary,
  type ConversationTreeBranch,
  type ConversationTreeSnapshot,
  type PromptImageInput,
  type ServerEvent,
} from "../shared/protocol.ts";
import {
  buildProjectBuiltinExtensions,
  isBuiltinToolExposure,
  isBuiltinToolId,
  normalizeBuiltinToolOverrides,
  resolveAllBuiltinToolSettings,
  type BuiltinToolConfig,
  type BuiltinToolId,
} from "./builtin-tools.ts";
import { createChatHarnessOptions, type ProjectAgentSettings } from "./chat.ts";
import { D1ProjectCredentialStore } from "./credentials.ts";
import { buildProjectMcpExtensions, McpClientManager } from "./mcp.ts";
import { createProjectModels, isSupportedProviderId } from "./providers.ts";
import { KeyedSerialQueue } from "./serial.ts";
import {
  createGreetingAssistantMessage,
  createTavernExtension,
  TavernDoc,
  TavernGreetingEntry,
} from "./tavern/extension.ts";
import {
  parseCharacterCardJson,
  renderTavernSystemPrompt,
  resolveCardGreeting,
} from "./tavern/parser.ts";
import { TavernAssetStore } from "./tavern/store.ts";
import {
  collectCascadeDeleteIds,
  resolveTreeTopology,
  summarizeEntriesToTreeNodes,
  type ConversationMetaEntry,
} from "./tree.ts";

export const INTERNAL_PROJECT_ID_HEADER = "x-pi-project-id";
export const INTERNAL_USER_ID_HEADER = "x-pi-user-id";
export const INTERNAL_USER_NAME_HEADER = "x-pi-user-name";

const PROJECT_ID_STORAGE_KEY = "app:project-id";
const SETTINGS_STORAGE_KEY = "app:settings";
const CONVERSATION_META_STORAGE_KEY = "app:conversation-meta";
const PENDING_PROMPTS_STORAGE_KEY = "app:pending-prompts";
const CODEMODE_MIGRATED_STORAGE_KEY = "app:codemode-migrated-v1";
const HEARTBEAT_MS = 60_000;
const CODEMODE_TIMEOUT_MS = 60_000;
const CONVERSATION_PAGE_SIZE = 100;

interface PendingPromptEntry {
  readonly requestId: string;
  readonly conversationId: ConversationId;
  readonly content: UserInput;
}

type ConversationCommandReceipt = {
  command: "prompt.submit" | "conversation.fork" | "tavern.create";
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
};

type WSMessage = string | ArrayBuffer;

export interface ProjectSettingsSnapshot {
  readonly defaultModel?: ModelRef;
  readonly systemPrompt?: string;
  readonly enabledModels?: readonly ModelRef[];
  readonly builtinTools: Readonly<Record<BuiltinToolId, BuiltinToolConfig>>;
}

export interface ProjectSettingsPatch {
  readonly defaultModel?: ModelRef | null | undefined;
  readonly systemPrompt?: string | null | undefined;
  readonly enabledModels?: readonly ModelRef[] | null | undefined;
  readonly builtinTools?: Readonly<Record<string, BuiltinToolConfig>> | null | undefined;
}

const modelRefKey = (model: ModelRef): string => `${model.provider}\0${model.modelId}`;

const isModelIncluded = (
  model: ModelRef,
  enabledModels: readonly ModelRef[] | undefined,
): boolean => {
  if (enabledModels === undefined || enabledModels.length === 0) return true;
  const targetKey = modelRefKey(model);
  return enabledModels.some((item) => modelRefKey(item) === targetKey);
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
        state.conversationId > 0))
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

const TREE_ENTRY_SCAN_PAGE = 200;
const MAX_TREE_ENTRIES_PER_BRANCH = 2_000;

export class Session extends DurableObject<Env> {
  #harness!: Harness;
  #models!: MutableModels;
  #sandbox!: RemoteCodemodeSandbox;
  #registry!: Registry;
  #mcpClients!: McpClientManager;
  #tavernStore!: TavernAssetStore;
  #tavernExtension!: Extension;
  readonly #installedBuiltinExtensions = new Set<string>();
  readonly #installedMcpExtensions = new Set<string>();
  #mcpSyncChain: Promise<void> = Promise.resolve();
  #projectId: string | undefined;
  #settings: ProjectAgentSettings = {};
  #conversationMeta: Record<string, ConversationMetaEntry> = {};
  #pendingPrompts: PendingPromptEntry[] = [];
  #needsResume = false;
  #pendingPromptDrain: Promise<void> = Promise.resolve();
  readonly #views = new Map<WebSocket, WatchHandle<ConversationView>>();
  readonly #connectionOperations = new KeyedSerialQueue<WebSocket>();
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

    const [projectId, settings, conversationMeta, pendingPrompts] = await Promise.all([
      this.ctx.storage.get<string>(PROJECT_ID_STORAGE_KEY),
      this.ctx.storage.get<ProjectAgentSettings>(SETTINGS_STORAGE_KEY),
      this.ctx.storage.get<Record<string, ConversationMetaEntry>>(CONVERSATION_META_STORAGE_KEY),
      this.ctx.storage.get<PendingPromptEntry[]>(PENDING_PROMPTS_STORAGE_KEY),
    ]);
    this.#projectId = projectId;
    this.#conversationMeta = conversationMeta ?? {};
    this.#pendingPrompts = Array.isArray(pendingPrompts) ? [...pendingPrompts] : [];

    const credentials = new D1ProjectCredentialStore(this.env.DB, () => this.#projectId);
    this.#models = createProjectModels(credentials);

    let settingsChanged = false;
    let cleanedEnabledModels = settings?.enabledModels;
    if (cleanedEnabledModels !== undefined) {
      const seen = new Set<string>();
      const valid: ModelRef[] = [];
      for (const item of cleanedEnabledModels) {
        if (!this.#isValidModel(item)) {
          settingsChanged = true;
          continue;
        }
        const key = modelRefKey(item);
        if (seen.has(key)) {
          settingsChanged = true;
          continue;
        }
        seen.add(key);
        valid.push({ provider: item.provider, modelId: item.modelId });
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

    const normalizedSettings: ProjectAgentSettings = {
      ...(cleanedDefaultModel === undefined ? {} : { defaultModel: cleanedDefaultModel }),
      ...(settings?.systemPrompt === undefined ? {} : { systemPrompt: settings.systemPrompt }),
      ...(cleanedEnabledModels === undefined ? {} : { enabledModels: cleanedEnabledModels }),
      ...(cleanedBuiltinTools === undefined ? {} : { builtinTools: cleanedBuiltinTools }),
    };
    if (settingsChanged) {
      await this.ctx.storage.put(SETTINGS_STORAGE_KEY, normalizedSettings);
    }
    this.#settings = normalizedSettings;
    this.#registry = createRegistry();
    this.#mcpClients = new McpClientManager(this.env.DB);
    this.#tavernStore = new TavernAssetStore(this.ctx.storage);
    this.#tavernExtension = createTavernExtension(this.#tavernStore);
    const sandbox = new RemoteCodemodeSandbox({
      timeoutMs: CODEMODE_TIMEOUT_MS,
      remote: () => this.env.CODEMODE_SANDBOX.getByName(crypto.randomUUID()),
    });
    this.#sandbox = sandbox;

    const storage = await openDurableObjectSqliteStorage(this.ctx.storage);
    let harness: Harness;
    try {
      const chatOptions = createChatHarnessOptions({
        models: this.#models,
        sandbox,
        registry: this.#registry,
        tavernExtension: this.#tavernExtension,
        getSettings: () => this.#settings,
      });
      this.#syncBuiltinExtensions();
      await this.#syncMcpExtensions();
      harness = await Harness.open(
        storage,
        {
          ...chatOptions,
          onReport: ({ error, ...report }) =>
            reportError("Harness reported a failure", error, report),
          onWake: (wake) => void this.#arm(wake).catch(() => this.ctx.abort("Alarm write failed")),
        },
        BACKGROUND_CONTEXT,
      );
    } catch (error) {
      await sandbox.close().catch(() => undefined);
      throw error;
    }

    void harness.closed.then((end) => {
      void sandbox.close().catch(() => undefined);
      void this.#mcpClients.close().catch(() => undefined);
      if (end.kind === "failed") this.ctx.abort("Harness failed");
    });

    try {
      this.#harness = harness;
      await this.#enableCodemodeOnExistingConversations();
      await this.#restoreViews();
      const wake = harness.wake();
      // Defer harness resumption to alarm() so outbound model requests run outside eyeball request context.
      this.#needsResume = wake.active || wake.at !== undefined;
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
    await this.#syncMcpExtensions();
  }

  #syncBuiltinExtensions(): void {
    const nextExtensions = buildProjectBuiltinExtensions(this.#settings.builtinTools);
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

  async syncMcpTools(projectId: string): Promise<void> {
    if (this.#projectId !== projectId) {
      await this.#ensureProjectId(projectId);
      return;
    }
    await this.#syncMcpExtensions(true);
  }

  async getSettings(projectId?: string): Promise<ProjectSettingsSnapshot> {
    if (projectId !== undefined) await this.#ensureProjectId(projectId);
    return {
      ...(this.#settings.defaultModel === undefined
        ? {}
        : { defaultModel: this.#settings.defaultModel }),
      ...(this.#settings.systemPrompt === undefined
        ? {}
        : { systemPrompt: this.#settings.systemPrompt }),
      ...(this.#settings.enabledModels === undefined
        ? {}
        : { enabledModels: this.#settings.enabledModels }),
      builtinTools: resolveAllBuiltinToolSettings(this.#settings.builtinTools),
    };
  }

  async updateSettings(
    projectId: string,
    patch: ProjectSettingsPatch,
  ): Promise<ProjectSettingsSnapshot> {
    await this.#ensureProjectId(projectId);

    let nextEnabledModels = this.#settings.enabledModels;
    if (patch.enabledModels !== undefined) {
      if (patch.enabledModels === null) {
        nextEnabledModels = undefined;
      } else {
        const seen = new Set<string>();
        const normalized: ModelRef[] = [];
        for (const item of patch.enabledModels) {
          this.#assertValidModel(item);
          const key = modelRefKey(item);
          if (seen.has(key)) continue;
          seen.add(key);
          normalized.push({
            provider: item.provider,
            modelId: item.modelId,
          });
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

    let nextSystemPrompt = this.#settings.systemPrompt;
    if (patch.systemPrompt !== undefined) {
      if (patch.systemPrompt === null || patch.systemPrompt.trim().length === 0) {
        nextSystemPrompt = undefined;
      } else {
        nextSystemPrompt = patch.systemPrompt.trim();
      }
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

    const nextSettings: ProjectAgentSettings = {
      ...(nextDefaultModel === undefined ? {} : { defaultModel: nextDefaultModel }),
      ...(nextSystemPrompt === undefined ? {} : { systemPrompt: nextSystemPrompt }),
      ...(nextEnabledModels === undefined ? {} : { enabledModels: nextEnabledModels }),
      ...(nextBuiltinTools === undefined ? {} : { builtinTools: nextBuiltinTools }),
    };

    await this.ctx.storage.put(SETTINGS_STORAGE_KEY, nextSettings);
    this.#settings = nextSettings;
    if (builtinToolsChanged) {
      this.#syncBuiltinExtensions();
    }

    // If root conversation already exists with no model configured yet, apply the newly set default model.
    if (nextDefaultModel !== undefined) {
      await this.#harness.commit(async (tx) => {
        const root = await tx.conversation(ROOT_CONVERSATION_ID);
        if (root === undefined) return;
        const agent = await tx.doc(AgentDoc, root.id);
        if (agent.model === undefined) {
          await configure(tx, root.id, { model: nextDefaultModel });
        }
      }, BACKGROUND_CONTEXT);
    }

    return this.getSettings();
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
    this.#pendingPrompts = [];
    this.#needsResume = false;
    for (const socket of this.#connections()) {
      await this.#stopView(socket);
      try {
        socket.close(4004, "Project deleted");
      } catch {
        // Socket may already be closing.
      }
    }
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
    await this.#drainPendingPrompts();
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

  #isValidModel(model: ModelRef): boolean {
    if (!isSupportedProviderId(model.provider)) return false;
    return this.#models.getModel(model.provider, model.modelId) !== undefined;
  }

  #assertValidModel(model: ModelRef): void {
    if (!isSupportedProviderId(model.provider)) {
      throw new Error(`Unsupported provider: ${model.provider}`);
    }
    const found = this.#models.getModel(model.provider, model.modelId);
    if (found === undefined) {
      throw new Error(`Unknown model ${model.provider}/${model.modelId}`);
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
      return agent.model ?? this.#settings.defaultModel;
    }, BACKGROUND_CONTEXT);
  }

  async #submitPromptInternal(
    username: string,
    input: Extract<ClientCommand, { type: "prompt.submit" }>,
  ): Promise<{ readonly conversationId: ConversationId; readonly created: boolean }> {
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

      const result = await this.#harness.commit(async (tx) => {
        const doc = await tx.doc(ConversationCommandReceipts, input.requestId, null);
        const existing = doc.receipt;
        if (existing !== undefined) {
          return { conversationId: existing.conversationId, created: false };
        }
        const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
        if (input.model !== undefined || input.thinkingLevel !== undefined) {
          const clampedThinking = this.#clampThinkingLevelForModel(
            effectiveModel,
            input.thinkingLevel ?? "off",
          );
          await configure(tx, conv.id, {
            ...(input.model === undefined ? {} : { model: input.model }),
            thinkingLevel: clampedThinking,
          });
        }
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
      if (images.length > 0) {
        const effectiveModel = await this.#resolveConversationEffectiveModel(conversation.id);
        this.#assertModelSupportsImages(effectiveModel);
      }
    }

    if (created) {
      await this.#broadcastSessionSnapshot();
    }

    // Queue submission for alarm() so outbound model fetches are decoupled from eyeball request contexts.
    await this.#enqueuePendingPrompt({
      requestId: input.requestId,
      conversationId: conversation.id,
      content: buildAttributedUserInput(username, text, images),
    });

    return { conversationId: conversation.id, created };
  }

  async #forkConversationInternal(
    username: string,
    sourceId: ConversationId,
    input: Extract<ClientCommand, { type: "conversation.fork" }>,
  ): Promise<{ readonly conversationId: ConversationId; readonly created: boolean }> {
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
      const copiedModel = sourceAgent.model;
      const copiedThinking = sourceAgent.thinkingLevel;

      let forkedRecord: ConversationRecord;
      if (targetAt !== undefined) {
        forkedRecord = await tx.forkConversation(targetParentId, targetAt, {
          ownership: { kind: "ownerless" },
        });
      } else {
        forkedRecord = await tx.createConversation({
          ownership: { kind: "ownerless" },
        });
        if (copiedModel !== undefined || copiedThinking !== undefined) {
          await configure(tx, forkedRecord.id, {
            ...(copiedModel === undefined ? {} : { model: copiedModel }),
            ...(copiedThinking === undefined ? {} : { thinkingLevel: copiedThinking }),
          });
        }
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

    if (hasInitialInput) {
      await this.#enqueuePendingPrompt({
        requestId: input.requestId,
        conversationId: forkResult.conversationId,
        content: buildAttributedUserInput(username, initialText, images),
      });
    }

    return { conversationId: forkResult.conversationId, created: forkResult.created };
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
      case "conversation.open":
        await this.#requireConversation(command.conversationId as ConversationId);
        await this.#watchConversation(socket, command.conversationId as ConversationId);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
        });
        return;

      case "conversation.detach": {
        await this.#stopView(socket);
        const state = connectionState(socket);
        if (state !== null) {
          setConnectionState(socket, { userId: state.userId, username: state.username });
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
        const key = String(conversation.id);
        const existing = this.#conversationMeta[key];
        const nextMeta: Record<string, ConversationMetaEntry> = {
          ...this.#conversationMeta,
          [key]: { ...existing, title: command.title },
        };
        await this.ctx.storage.put(CONVERSATION_META_STORAGE_KEY, nextMeta);
        this.#conversationMeta = nextMeta;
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
          await this.#removePendingPromptsForConversation(cid);
          const conv = await this.#harness.conversation(cid, BACKGROUND_CONTEXT);
          await conv?.abort(BACKGROUND_CONTEXT).catch(() => undefined);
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
            setConnectionState(conn, { userId: connState.userId, username: connState.username });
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
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: conversation.id,
          page: { items: page.items, ...(page.next === undefined ? {} : { next: page.next }) },
        });
        return;
      }

      case "prompt.submit": {
        const state = connectionState(socket);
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
        });
        return;
      }

      case "conversation.model": {
        const id = command.conversationId as ConversationId;
        this.#assertAllowedModel(command.model);
        await this.#requireConversation(id);
        await this.#harness.commit(async (tx) => {
          const agent = await tx.doc(AgentDoc, id);
          const nextThinkingLevel = this.#clampThinkingLevelForModel(
            command.model,
            agent.thinkingLevel ?? "off",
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

      case "conversation.abort": {
        const conversation = await this.#requireConversation(
          command.conversationId as ConversationId,
        );
        await this.#removePendingPromptsForConversation(conversation.id);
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

      case "tavern.create": {
        const result = await this.#createTavernConversationInternal(command);
        await this.#watchConversation(socket, result.conversationId);
        this.#send(socket, {
          type: "command.result",
          command: command.type,
          requestId: command.requestId,
          ok: true,
          conversationId: result.conversationId,
        });
        return;
      }
    }
  }

  async #createTavernConversationInternal(
    input: Extract<ClientCommand, { type: "tavern.create" }>,
  ): Promise<{ readonly conversationId: ConversationId; readonly created: boolean }> {
    if (input.model !== undefined) {
      this.#assertAllowedModel(input.model);
    }

    const card = parseCharacterCardJson(input.cardJson);
    // Validate total prompt length up front before persisting anything.
    renderTavernSystemPrompt(card);

    const cardAssetId = await this.#tavernStore.putCard(card);
    const greetingIndex = input.greetingIndex ?? 0;
    const greetingText = resolveCardGreeting(card, greetingIndex);
    const effectiveModel = input.model ?? this.#settings.defaultModel;

    const result = await this.#harness.commit(async (tx) => {
      const receiptDoc = await tx.doc(ConversationCommandReceipts, input.requestId, null);
      if (receiptDoc.receipt !== undefined) {
        return { conversationId: receiptDoc.receipt.conversationId, created: false };
      }

      const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const clampedThinking = this.#clampThinkingLevelForModel(
        effectiveModel,
        input.thinkingLevel ?? "off",
      );
      await configure(tx, conv.id, {
        extensions: [this.#tavernExtension],
        ...(input.model === undefined ? {} : { model: input.model }),
        thinkingLevel: clampedThinking,
      });

      const tavernDoc = await tx.doc(TavernDoc, conv.id);
      tavernDoc.enabled = true;
      tavernDoc.cardAssetId = cardAssetId;
      tavernDoc.characterName = card.name;
      tavernDoc.lorebookEntryCount = card.embeddedLorebook?.entries.length ?? 0;
      tavernDoc.greetingIndex = greetingIndex;

      if (greetingText.length > 0) {
        await tx.appendEntry(TavernGreetingEntry, conv.id, {
          data: {
            characterName: card.name,
            greetingIndex,
          },
          model: [createGreetingAssistantMessage(greetingText, Date.now())],
        });
      }

      receiptDoc.receipt = {
        command: "tavern.create",
        conversationId: conv.id,
      };
      return { conversationId: conv.id, created: true };
    }, BACKGROUND_CONTEXT);

    if (result.created) {
      const key = String(result.conversationId);
      const title = card.name.slice(0, 100);
      const nextMeta: Record<string, ConversationMetaEntry> = {
        ...this.#conversationMeta,
        [key]: { ...this.#conversationMeta[key], title },
      };
      await this.ctx.storage.put(CONVERSATION_META_STORAGE_KEY, nextMeta);
      this.#conversationMeta = nextMeta;
      await this.#broadcastSessionSnapshot();
    }

    return result;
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
    this.#send(socket, {
      type: "session.snapshot",
      conversations: await this.#sessionSnapshot(),
    });
  }

  async #broadcastSessionSnapshot(): Promise<void> {
    this.#broadcast({
      type: "session.snapshot",
      conversations: await this.#sessionSnapshot(),
    });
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
      return resolveTreeTopology(allRecords, this.#conversationMeta).summaries;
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

  async #watchConversation(socket: WebSocket, conversationId: ConversationId): Promise<void> {
    await this.#stopView(socket);
    const state = connectionState(socket);
    if (state === null) return;
    setConnectionState(socket, { userId: state.userId, username: state.username });

    const conversation = await this.#requireConversation(conversationId);
    const view = await conversation.watch(BACKGROUND_CONTEXT);
    this.#views.set(socket, view);
    setConnectionState(socket, {
      userId: state.userId,
      username: state.username,
      conversationId,
    });

    this.#send(socket, { type: "conversation.view", conversationId, view: view.value });
    view.start(async (call) => {
      if (this.#views.get(socket) !== view || call.kind !== "value") return;
      this.#send(socket, { type: "conversation.ops", conversationId, ops: call.ops });
    });
    void view.closed.finally(() => {
      if (this.#views.get(socket) === view) this.#views.delete(socket);
    });
  }

  async #stopView(socket: WebSocket): Promise<void> {
    const view = this.#views.get(socket);
    if (view === undefined) return;
    this.#views.delete(socket);
    await view.stop();
  }

  async #restoreViews(): Promise<void> {
    for (const socket of this.#connections()) {
      const attachment = connectionState(socket);
      if (
        attachment?.conversationId !== undefined &&
        !this.#conversationMeta[String(attachment.conversationId)]?.deleted
      ) {
        await this.#watchConversation(socket, attachment.conversationId as ConversationId);
      }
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

  async #persistPendingPrompts(): Promise<void> {
    if (this.#pendingPrompts.length === 0) {
      await this.ctx.storage.delete(PENDING_PROMPTS_STORAGE_KEY);
    } else {
      await this.ctx.storage.put(PENDING_PROMPTS_STORAGE_KEY, this.#pendingPrompts);
    }
  }

  async #enqueuePendingPrompt(entry: PendingPromptEntry): Promise<void> {
    if (!this.#pendingPrompts.some((item) => item.requestId === entry.requestId)) {
      this.#pendingPrompts = [...this.#pendingPrompts, entry];
      await this.#persistPendingPrompts();
    }
    await this.#arm(this.#harness.wake());
  }

  async #removePendingPromptsForConversation(conversationId: ConversationId): Promise<void> {
    const next = this.#pendingPrompts.filter((item) => item.conversationId !== conversationId);
    if (next.length === this.#pendingPrompts.length) return;
    this.#pendingPrompts = next;
    await this.#persistPendingPrompts();
  }

  #drainPendingPrompts(): Promise<void> {
    const run = this.#pendingPromptDrain.then(async () => {
      while (this.#pendingPrompts.length > 0) {
        const next = this.#pendingPrompts[0];
        if (next === undefined) break;
        try {
          const conversation = await this.#requireConversation(next.conversationId);
          await conversation.submit(
            {
              type: "input",
              content: next.content,
              requestId: next.requestId,
              whenBusy: "followUp",
            },
            BACKGROUND_CONTEXT,
          );
        } catch (error) {
          reportError("Deferred prompt submission failed", error, {
            conversationId: next.conversationId,
            requestId: next.requestId,
          });
        } finally {
          this.#pendingPrompts = this.#pendingPrompts.filter(
            (item) => item.requestId !== next.requestId,
          );
          await this.#persistPendingPrompts();
        }
      }
    });
    this.#pendingPromptDrain = run.catch(() => undefined);
    return run;
  }

  #arm(wake: Wake): Promise<void> {
    const write = this.#alarmWrites.then(async () => {
      if (this.#pendingPrompts.length > 0 || this.#needsResume) {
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
