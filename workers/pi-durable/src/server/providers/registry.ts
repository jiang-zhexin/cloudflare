import type {
  AnyModel,
  Api,
  ApiStreamOptions,
  AssistantImages,
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierOptions,
  ClassifierResult,
  Credential,
  CredentialStore,
  DeferredCancelOptions,
  DeferredFetchOptions,
  DeferredHandle,
  FetchFunction,
  ImageApi,
  ImageModel,
  ImagesContext,
  ImagesOptions,
  Model,
  Models,
  ModelsStore,
  ModelThinkingLevel,
  ModelImageInputLimits,
  ModelType,
  ModelTypeMap,
  OAuthCredential,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createModels,
  createProvider,
  getModelType,
  getSupportedThinkingLevels,
  isModelType,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai/models";
import { antLingProvider } from "@earendil-works/pi-ai/providers/ant-ling";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { basetenProvider } from "@earendil-works/pi-ai/providers/baseten";
import { cerebrasProvider } from "@earendil-works/pi-ai/providers/cerebras";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { groqProvider } from "@earendil-works/pi-ai/providers/groq";
import { huggingfaceProvider } from "@earendil-works/pi-ai/providers/huggingface";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";
import { metaProvider } from "@earendil-works/pi-ai/providers/meta";
import { minimaxProvider } from "@earendil-works/pi-ai/providers/minimax";
import { minimaxCnProvider } from "@earendil-works/pi-ai/providers/minimax-cn";
import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";
import { moonshotaiProvider } from "@earendil-works/pi-ai/providers/moonshotai";
import { moonshotaiCnProvider } from "@earendil-works/pi-ai/providers/moonshotai-cn";
import { nvidiaProvider } from "@earendil-works/pi-ai/providers/nvidia";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { opencodeProvider } from "@earendil-works/pi-ai/providers/opencode";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { qwenTokenPlanProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan";
import { qwenTokenPlanCnProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan-cn";
import { qwenTokenPlanIndividualProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan-individual";
import { qwenTokenPlanIndividualCnProvider } from "@earendil-works/pi-ai/providers/qwen-token-plan-individual-cn";
import { radiusProvider } from "@earendil-works/pi-ai/providers/radius";
import { togetherProvider } from "@earendil-works/pi-ai/providers/together";
import { typesafeProvider } from "@earendil-works/pi-ai/providers/typesafe";
import { vercelAIGatewayProvider } from "@earendil-works/pi-ai/providers/vercel-ai-gateway";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { xiaomiProvider } from "@earendil-works/pi-ai/providers/xiaomi";
import { xiaomiTokenPlanAmsProvider } from "@earendil-works/pi-ai/providers/xiaomi-token-plan-ams";
import { xiaomiTokenPlanCnProvider } from "@earendil-works/pi-ai/providers/xiaomi-token-plan-cn";
import { xiaomiTokenPlanSgpProvider } from "@earendil-works/pi-ai/providers/xiaomi-token-plan-sgp";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import { zaiCodingCnProvider } from "@earendil-works/pi-ai/providers/zai-coding-cn";

import { agyApi } from "./agy/api.ts";
import { agyCredential, fetchAgyModels, AGY_IMAGE_API, AGY_PROVIDER_ID } from "./agy/core.ts";
import { agyImagesApi } from "./agy/images.ts";
import { createWorkersAgyOAuth } from "./agy/oauth.ts";
import {
  createWorkersGitHubCopilotOAuth,
  createWorkersKimiCodingOAuth,
  createWorkersRadiusOAuth,
  createWorkersXaiOAuth,
} from "./device-oauth.ts";
import { createWorkersOpenAIChatGPTOAuth, OPENAI_PROVIDER_ID } from "./openai-chatgpt-oauth.ts";

function workersAgyProvider(fetchImpl?: FetchFunction): Provider {
  return createProvider({
    id: AGY_PROVIDER_ID,
    name: "Antigravity",
    auth: { oauth: createWorkersAgyOAuth(fetchImpl) },
    models: [],
    fetchModels: async ({ credential, signal }) => {
      if (credential?.type !== "oauth") {
        throw new Error("Antigravity 凭证缺失，请重新授权。");
      }
      return fetchAgyModels(agyCredential(credential), signal, fetchImpl);
    },
    images: { [AGY_IMAGE_API]: agyImagesApi },
    api: agyApi,
  }) as Provider;
}

function workersOpenAIProvider(fetchImpl?: FetchFunction): Provider {
  const base = openaiProvider();
  return {
    ...base,
    auth: {
      ...base.auth,
      oauth: createWorkersOpenAIChatGPTOAuth(fetchImpl),
    },
  };
}

function workersGitHubCopilotProvider(fetchImpl?: FetchFunction): Provider {
  const base = githubCopilotProvider() as Provider;
  return {
    ...base,
    auth: {
      ...base.auth,
      oauth: createWorkersGitHubCopilotOAuth(fetchImpl),
    },
  };
}

function workersKimiCodingProvider(fetchImpl?: FetchFunction): Provider {
  const base = kimiCodingProvider() as Provider;
  return {
    ...base,
    auth: {
      ...base.auth,
      oauth: createWorkersKimiCodingOAuth(fetchImpl),
    },
  };
}

function workersXaiProvider(fetchImpl?: FetchFunction): Provider {
  const base = xaiProvider() as Provider;
  return {
    ...base,
    auth: {
      ...base.auth,
      oauth: createWorkersXaiOAuth(fetchImpl),
    },
  };
}

function workersRadiusProvider(fetchImpl?: FetchFunction): Provider {
  const base = radiusProvider() as Provider;
  return {
    ...base,
    auth: {
      ...base.auth,
      oauth: createWorkersRadiusOAuth(fetchImpl),
    },
  };
}

function withDefaultFetch(provider: Provider, fetchImpl: FetchFunction): Provider {
  return {
    ...provider,
    stream<T extends Api>(
      model: Model<T>,
      context: TranscriptContext,
      options?: ApiStreamOptions<T>,
    ) {
      return provider.stream(model, context, {
        ...options,
        fetch: options?.fetch ?? fetchImpl,
      } as ApiStreamOptions<T>);
    },
    streamSimple(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
      return provider.streamSimple(model, context, {
        ...options,
        fetch: options?.fetch ?? fetchImpl,
      });
    },
    ...(provider.fetchDeferred === undefined
      ? {}
      : {
          fetchDeferred(model: Model<Api>, handle: DeferredHandle, options?: DeferredFetchOptions) {
            return provider.fetchDeferred!(model, handle, {
              ...options,
              fetch: options?.fetch ?? fetchImpl,
            });
          },
        }),
    ...(provider.cancelDeferred === undefined
      ? {}
      : {
          cancelDeferred(
            model: Model<Api>,
            handle: DeferredHandle,
            options?: DeferredCancelOptions,
          ) {
            return provider.cancelDeferred!(model, handle, {
              ...options,
              fetch: options?.fetch ?? fetchImpl,
            });
          },
        }),
    ...(provider.generateImages === undefined
      ? {}
      : {
          generateImages(
            model: ImageModel<ImageApi>,
            context: ImagesContext,
            options?: ImagesOptions,
          ) {
            return provider.generateImages!(model, context, {
              ...options,
              fetch: options?.fetch ?? fetchImpl,
            });
          },
        }),
    ...(provider.classify === undefined
      ? {}
      : {
          classify(
            model: ClassifierModel<ClassifierApi>,
            context: ClassifierContext,
            options?: ClassifierOptions,
          ) {
            return provider.classify!(model, context, {
              ...options,
              fetch: options?.fetch ?? fetchImpl,
            });
          },
        }),
  };
}

export type ProviderAuthType = "api_key" | "oauth";
export type ProviderOAuthFlow = "callback_url" | "device_code";
export type CallbackOAuthProviderId = "openai" | "agy";

interface ProviderRegistryEntry<TId extends string = string> {
  readonly id: TId;
  readonly factory: (fetchImpl?: FetchFunction) => Provider;
  readonly authTypes: readonly ProviderAuthType[];
  readonly oauthFlow?: ProviderOAuthFlow;
  readonly oauthLabel?: string;
  /**
   * 仅对接入了 Cloudflare 且对 CN 地区存在访问限制的提供商启用 `cleanFetch`：
   * 在 workerd 中，浏览器事件（WebSocket / fetch / RPC）会让 DO 的 `IoContext` 继承请求来源的地域信息，
   * 通过 DO `alarm()` 派发出站请求可剥离该地域上下文以绕过 Cloudflare 地区拦截；
   * 未受影响的提供商直接走 `globalThis.fetch`，避免每次请求额外增加一次 alarm 调度开销。
   */
  readonly cleanFetch?: boolean;
}

const defineProvider = <const TId extends string>(
  entry: ProviderRegistryEntry<TId>,
): ProviderRegistryEntry<TId> => entry;

const PROVIDER_REGISTRY = [
  defineProvider({
    id: AGY_PROVIDER_ID,
    factory: workersAgyProvider,
    authTypes: ["oauth"],
    oauthFlow: "callback_url",
    oauthLabel: "Sign in with Google (Antigravity)",
    cleanFetch: true,
  }),
  defineProvider({
    id: "ant-ling",
    factory: () => antLingProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "anthropic",
    factory: () => anthropicProvider() as Provider,
    authTypes: ["api_key"],
    cleanFetch: true,
  }),
  defineProvider({
    id: "baseten",
    factory: () => basetenProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "cerebras",
    factory: () => cerebrasProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "deepseek",
    factory: () => deepseekProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "fireworks",
    factory: () => fireworksProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "github-copilot",
    factory: workersGitHubCopilotProvider,
    authTypes: ["oauth"],
    oauthFlow: "device_code",
    oauthLabel: "Sign in with GitHub Copilot",
  }),
  defineProvider({
    id: "google",
    factory: () => googleProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "groq",
    factory: () => groqProvider() as Provider,
    authTypes: ["api_key"],
    cleanFetch: true,
  }),
  defineProvider({
    id: "huggingface",
    factory: () => huggingfaceProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "kimi-coding",
    factory: workersKimiCodingProvider,
    authTypes: ["api_key", "oauth"],
    oauthFlow: "device_code",
    oauthLabel: "Sign in with Kimi Code",
  }),
  defineProvider({
    id: "meta",
    factory: () => metaProvider() as Provider,
    authTypes: ["api_key"],
    cleanFetch: true,
  }),
  defineProvider({
    id: "minimax",
    factory: () => minimaxProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "minimax-cn",
    factory: () => minimaxCnProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "mistral",
    factory: () => mistralProvider() as Provider,
    authTypes: ["api_key"],
    cleanFetch: true,
  }),
  defineProvider({
    id: "moonshotai",
    factory: () => moonshotaiProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "moonshotai-cn",
    factory: () => moonshotaiCnProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "nvidia",
    factory: () => nvidiaProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: OPENAI_PROVIDER_ID,
    factory: workersOpenAIProvider,
    authTypes: ["api_key", "oauth"],
    oauthFlow: "callback_url",
    oauthLabel: "Sign in with ChatGPT",
    cleanFetch: true,
  }),
  defineProvider({
    id: "opencode",
    factory: () => opencodeProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "opencode-go",
    factory: () => opencodeGoProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "openrouter",
    factory: () => openrouterProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "qwen-token-plan",
    factory: () => qwenTokenPlanProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "qwen-token-plan-cn",
    factory: () => qwenTokenPlanCnProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "qwen-token-plan-individual",
    factory: () => qwenTokenPlanIndividualProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "qwen-token-plan-individual-cn",
    factory: () => qwenTokenPlanIndividualCnProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "radius",
    factory: workersRadiusProvider,
    authTypes: ["api_key", "oauth"],
    oauthFlow: "device_code",
    oauthLabel: "Sign in with Radius",
    cleanFetch: true,
  }),
  defineProvider({
    id: "together",
    factory: () => togetherProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "typesafe",
    factory: () => typesafeProvider() as Provider,
    authTypes: ["api_key"],
    cleanFetch: true,
  }),
  defineProvider({
    id: "vercel-ai-gateway",
    factory: () => vercelAIGatewayProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "xai",
    factory: workersXaiProvider,
    authTypes: ["api_key", "oauth"],
    oauthFlow: "device_code",
    oauthLabel: "Sign in with X",
    cleanFetch: true,
  }),
  defineProvider({
    id: "xiaomi",
    factory: () => xiaomiProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "xiaomi-token-plan-ams",
    factory: () => xiaomiTokenPlanAmsProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "xiaomi-token-plan-cn",
    factory: () => xiaomiTokenPlanCnProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "xiaomi-token-plan-sgp",
    factory: () => xiaomiTokenPlanSgpProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "zai",
    factory: () => zaiProvider() as Provider,
    authTypes: ["api_key"],
  }),
  defineProvider({
    id: "zai-coding-cn",
    factory: () => zaiCodingCnProvider() as Provider,
    authTypes: ["api_key"],
  }),
] as const;

export type SupportedProviderId = (typeof PROVIDER_REGISTRY)[number]["id"];

export const SUPPORTED_PROVIDER_IDS = PROVIDER_REGISTRY.map(
  (entry) => entry.id,
) as unknown as readonly [SupportedProviderId, ...SupportedProviderId[]];

export const API_KEY_PROVIDER_IDS = PROVIDER_REGISTRY.filter((entry) =>
  entry.authTypes.includes("api_key"),
).map((entry) => entry.id) as unknown as readonly [SupportedProviderId, ...SupportedProviderId[]];

export const OAUTH_PROVIDER_IDS = PROVIDER_REGISTRY.filter((entry) =>
  entry.authTypes.includes("oauth"),
).map((entry) => entry.id) as unknown as readonly [SupportedProviderId, ...SupportedProviderId[]];

export const CALLBACK_OAUTH_PROVIDER_IDS = PROVIDER_REGISTRY.filter(
  (entry) => entry.oauthFlow === "callback_url",
).map((entry) => entry.id) as unknown as readonly [
  CallbackOAuthProviderId,
  ...CallbackOAuthProviderId[],
];

const PROVIDER_REGISTRY_BY_ID = new Map<string, ProviderRegistryEntry>(
  PROVIDER_REGISTRY.map((entry) => [entry.id, entry]),
);

export function isSupportedProviderId(value: string): value is SupportedProviderId {
  return PROVIDER_REGISTRY_BY_ID.has(value);
}

export function getProviderAuthTypes(providerId: string): readonly ProviderAuthType[] {
  return PROVIDER_REGISTRY_BY_ID.get(providerId)?.authTypes ?? [];
}

export function createRegisteredProvider(
  providerId: string,
  fetchImpl?: FetchFunction,
): Provider | undefined {
  const entry = PROVIDER_REGISTRY_BY_ID.get(providerId);
  if (entry === undefined) return undefined;
  const scopedFetch = entry.cleanFetch === true ? fetchImpl : undefined;
  const provider = entry.factory(scopedFetch);
  return scopedFetch === undefined ? provider : withDefaultFetch(provider, scopedFetch);
}

export function createProjectModels(
  credentials: CredentialStore,
  options?: {
    readonly modelsStore?: ModelsStore;
    readonly fetchImpl?: FetchFunction;
  },
): MutableModels {
  const models = createModels({
    credentials,
    modelsStore: options?.modelsStore,
  });
  for (const entry of PROVIDER_REGISTRY) {
    const provider = createRegisteredProvider(entry.id, options?.fetchImpl);
    if (provider !== undefined) {
      models.setProvider(provider);
    }
  }
  return models;
}

export function createScopedProjectModels(
  base: MutableModels,
  isModelEnabled: (type: ModelType, provider: string, modelId: string) => boolean,
): Models {
  const allowsNonChat = (model: AnyModel): boolean => {
    const type = getModelType(model);
    if (type === "chat") return true;
    return isModelEnabled(type, model.provider, model.id);
  };

  return {
    getProviders: () => base.getProviders(),
    getProvider: (id) => base.getProvider(id),
    getModels: (provider) => base.getModels(provider),
    getModel: (provider, id) => base.getModel(provider, id),
    getModelsOfType: <TType extends ModelType>(
      type: TType,
      provider?: string,
    ): readonly ModelTypeMap[TType][] => {
      const list = base.getModelsOfType(type, provider);
      if (type === "chat") return list;
      return list.filter((model) => isModelEnabled(type, model.provider, model.id));
    },
    getModelOfType: <TType extends ModelType>(
      type: TType,
      provider: string,
      id: string,
    ): ModelTypeMap[TType] | undefined => {
      if (type !== "chat" && !isModelEnabled(type, provider, id)) {
        return undefined;
      }
      return base.getModelOfType(type, provider, id);
    },
    getAllModels: (provider) => base.getAllModels(provider).filter(allowsNonChat),
    refresh: (options) => base.refresh(options),
    checkAuth: (providerId, options) => base.checkAuth(providerId, options),
    getAvailable: (providerId, options) => base.getAvailable(providerId, options),
    getAvailableOfType: async <TType extends ModelType>(
      type: TType,
      providerId?: string,
      options?: Parameters<Models["getAvailableOfType"]>[2],
    ): Promise<readonly ModelTypeMap[TType][]> => {
      const list = await base.getAvailableOfType(type, providerId, options);
      if (type === "chat") return list;
      return list.filter((model) => isModelEnabled(type, model.provider, model.id));
    },
    getAllAvailable: async (providerId, options) =>
      (await base.getAllAvailable(providerId, options)).filter(allowsNonChat),
    getAuth: ((providerOrModel: string | AnyModel, overrides?: Parameters<Models["getAuth"]>[1]) =>
      typeof providerOrModel === "string"
        ? base.getAuth(providerOrModel, overrides)
        : base.getAuth(providerOrModel, overrides)) as Models["getAuth"],
    login: (providerId, type, interaction, options) =>
      base.login(providerId, type, interaction, options),
    logout: (providerId, options) => base.logout(providerId, options),
    stream: (model, context, options) => base.stream(model, context, options),
    complete: (model, context, options) => base.complete(model, context, options),
    streamSimple: (model, context, options) => base.streamSimple(model, context, options),
    completeSimple: (model, context, options) => base.completeSimple(model, context, options),
    streamDeferred: (model, handle, options) => base.streamDeferred(model, handle, options),
    fetchDeferred: (model, handle, options) => base.fetchDeferred(model, handle, options),
    cancelDeferred: (model, handle, options) => base.cancelDeferred(model, handle, options),
    generateImages: async (
      model: ImageModel<ImageApi>,
      context: ImagesContext,
      options?: Parameters<Models["generateImages"]>[2],
    ): Promise<AssistantImages> => {
      if (!isModelEnabled("image", model.provider, model.id)) {
        return {
          api: model.api,
          provider: model.provider,
          model: model.id,
          output: [],
          stopReason: "error",
          errorMessage: `Image model "${model.provider}/${model.id}" is disabled in project settings.`,
          timestamp: Date.now(),
        };
      }
      return base.generateImages(model, context, options);
    },
    classify: async (
      model: ClassifierModel<ClassifierApi>,
      context: ClassifierContext,
      options?: Parameters<Models["classify"]>[2],
    ): Promise<ClassifierResult> => {
      if (!isModelEnabled("classifier", model.provider, model.id)) {
        return {
          api: model.api,
          provider: model.provider,
          model: model.id,
          answers: {},
          stopReason: "error",
          errorMessage: `Classifier model "${model.provider}/${model.id}" is disabled in project settings.`,
          timestamp: Date.now(),
        };
      }
      return base.classify(model, context, options);
    },
  };
}

// pi-ai limits the whole request (including history) and/or one message.
// A new message alone must fit both; only the provider sees the final request.
export function maxPromptImages(limits?: ModelImageInputLimits): number | undefined {
  const { maxPerMessage, maxPerRequest } = limits ?? {};
  if (maxPerMessage === undefined) return maxPerRequest;
  if (maxPerRequest === undefined) return maxPerMessage;
  return Math.min(maxPerMessage, maxPerRequest);
}

export interface ProviderModelCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly reasoning: boolean;
  readonly thinkingLevels: readonly ModelThinkingLevel[];
  readonly maxPromptImages?: number;
  readonly supportsImages: boolean;
  readonly contextWindow: number;
}

export interface ProviderClassifierModelCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly supportsImages: boolean;
  readonly contextWindow: number;
  readonly oauthSupported: boolean;
}

export interface ProviderImageModelCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly supportsImages: boolean;
  readonly oauthSupported: boolean;
}

export interface ProviderSummary {
  readonly id: string;
  readonly name: string;
  readonly authTypes: readonly ProviderAuthType[];
  readonly oauthFlow?: ProviderOAuthFlow;
  readonly oauthLabel?: string;
}

export interface ProviderCatalogEntry extends ProviderSummary {
  readonly dynamic: boolean;
  readonly models: readonly ProviderModelCatalogEntry[];
  readonly classifierModels: readonly ProviderClassifierModelCatalogEntry[];
  readonly imageModels: readonly ProviderImageModelCatalogEntry[];
}

function summarizeProvider({ id, name }: Pick<Provider, "id" | "name">): ProviderSummary {
  const entry = PROVIDER_REGISTRY_BY_ID.get(id);
  return {
    id,
    name,
    authTypes: entry?.authTypes ?? [],
    oauthFlow: entry?.oauthFlow,
    oauthLabel: entry?.oauthLabel,
  };
}

let cachedSummaries: readonly ProviderSummary[] | undefined;

export function listProviderSummaries(): readonly ProviderSummary[] {
  if (cachedSummaries !== undefined) return cachedSummaries;
  cachedSummaries = PROVIDER_REGISTRY.map((entry) => summarizeProvider(entry.factory())).sort(
    (a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }),
  );
  return cachedSummaries;
}

const PROBE_OAUTH_CREDENTIAL: OAuthCredential = {
  type: "oauth",
  access: "",
  refresh: "",
  expires: 0,
};

export function serializeProviderCatalogEntry(
  provider: Provider,
  credential?: Credential,
): ProviderCatalogEntry {
  const rawChatModels = provider.getModels();
  const chatModels =
    credential !== undefined && provider.filterModels !== undefined
      ? provider.filterModels(rawChatModels, credential)
      : rawChatModels;
  const rawAllModels = provider.getAllModels?.() ?? rawChatModels;
  const allModels =
    credential !== undefined && provider.filterAllModels !== undefined
      ? provider.filterAllModels(rawAllModels, credential)
      : rawAllModels;
  const probeCredential = credential?.type === "oauth" ? credential : PROBE_OAUTH_CREDENTIAL;
  const oauthAllowedIds =
    provider.auth.oauth !== undefined && provider.filterAllModels !== undefined
      ? new Set(
          provider
            .filterAllModels(allModels, probeCredential)
            .map((model) => `${getModelType(model)}\0${model.id}`),
        )
      : null;
  const supportsOAuth = (type: ModelType, id: string): boolean => {
    if (provider.auth.oauth === undefined) return false;
    if (oauthAllowedIds === null) return true;
    return oauthAllowedIds.has(`${type}\0${id}`);
  };

  const classifierModels: ProviderClassifierModelCatalogEntry[] = [];
  const imageModels: ProviderImageModelCatalogEntry[] = [];
  for (const model of allModels) {
    if (isModelType(model, "classifier")) {
      classifierModels.push({
        id: model.id,
        name: model.name,
        supportsImages: model.input.includes("image"),
        contextWindow: model.contextWindow,
        oauthSupported: supportsOAuth("classifier", model.id),
      });
    } else if (isModelType(model, "image")) {
      imageModels.push({
        id: model.id,
        name: model.name,
        supportsImages: model.input.includes("image"),
        oauthSupported: supportsOAuth("image", model.id),
      });
    }
  }

  return {
    ...summarizeProvider(provider),
    dynamic: provider.refreshModels !== undefined,
    models: chatModels.map((model) => ({
      id: model.id,
      name: model.name,
      reasoning: model.reasoning,
      thinkingLevels: getSupportedThinkingLevels(model),
      maxPromptImages: maxPromptImages(model.inputLimits?.images),
      supportsImages: model.input.includes("image"),
      contextWindow: model.contextWindow,
    })),
    classifierModels,
    imageModels,
  };
}
