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
  ModelThinkingLevel,
  ModelType,
  ModelTypeMap,
  OAuthCredential,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createModels,
  getModelType,
  getSupportedThinkingLevels,
  isModelType,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";

import { createWorkersOpenAIChatGPTOAuth, OPENAI_PROVIDER_ID } from "./openai-chatgpt-oauth.ts";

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

const providerFactories = [
  workersOpenAIProvider,
  anthropicProvider,
  googleProvider,
  deepseekProvider,
  openrouterProvider,
] as const;

export const API_KEY_PROVIDER_IDS = [
  OPENAI_PROVIDER_ID,
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
] as const;

export const OAUTH_PROVIDER_IDS = [OPENAI_PROVIDER_ID] as const;

export const SUPPORTED_PROVIDER_IDS = [
  OPENAI_PROVIDER_ID,
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
] as const;

export type SupportedProviderId = (typeof SUPPORTED_PROVIDER_IDS)[number];
export type ProviderAuthType = "api_key" | "oauth";

export function isSupportedProviderId(value: string): value is SupportedProviderId {
  return (SUPPORTED_PROVIDER_IDS as readonly string[]).includes(value);
}

export function getProviderAuthTypes(providerId: string): readonly ProviderAuthType[] {
  const types: ProviderAuthType[] = [];
  if ((API_KEY_PROVIDER_IDS as readonly string[]).includes(providerId)) {
    types.push("api_key");
  }
  if ((OAUTH_PROVIDER_IDS as readonly string[]).includes(providerId)) {
    types.push("oauth");
  }
  return types;
}

export function createProjectModels(
  credentials: CredentialStore,
  fetchImpl?: FetchFunction,
): MutableModels {
  const models = createModels({ credentials });
  const providers: Provider[] = [
    workersOpenAIProvider(fetchImpl),
    anthropicProvider() as Provider,
    googleProvider() as Provider,
    deepseekProvider() as Provider,
    openrouterProvider() as Provider,
  ];
  for (const provider of providers) {
    models.setProvider(fetchImpl === undefined ? provider : withDefaultFetch(provider, fetchImpl));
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

export interface ProviderModelCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly reasoning: boolean;
  readonly thinkingLevels: readonly ModelThinkingLevel[];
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

interface ProviderSummary {
  readonly id: string;
  readonly name: string;
  readonly authTypes: readonly ProviderAuthType[];
}

function summarizeProvider({ id, name }: Pick<Provider, "id" | "name">): ProviderSummary {
  return { id, name, authTypes: getProviderAuthTypes(id) };
}

export function listProviderSummaries(): readonly ProviderSummary[] {
  return providerFactories.map((factory) => summarizeProvider(factory()));
}

export interface ProviderCatalogEntry extends ProviderSummary {
  readonly models: readonly ProviderModelCatalogEntry[];
  readonly classifierModels: readonly ProviderClassifierModelCatalogEntry[];
  readonly imageModels: readonly ProviderImageModelCatalogEntry[];
}

const PROBE_OAUTH_CREDENTIAL: OAuthCredential = {
  type: "oauth",
  access: "",
  refresh: "",
  expires: 0,
};

let cachedCatalog: readonly ProviderCatalogEntry[] | undefined;

export function listProviderCatalog(): readonly ProviderCatalogEntry[] {
  if (cachedCatalog !== undefined) return cachedCatalog;
  cachedCatalog = providerFactories.map((factory) => {
    const provider = factory() as Provider;
    const allModels = provider.getAllModels?.() ?? provider.getModels();
    const oauthAllowedIds =
      provider.auth.oauth !== undefined && provider.filterAllModels !== undefined
        ? new Set(
            provider
              .filterAllModels(allModels, PROBE_OAUTH_CREDENTIAL)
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
      models: provider.getModels().map((model) => ({
        id: model.id,
        name: model.name,
        reasoning: model.reasoning,
        thinkingLevels: getSupportedThinkingLevels(model),
        supportsImages: model.input.includes("image"),
        contextWindow: model.contextWindow,
      })),
      classifierModels,
      imageModels,
    };
  });
  return cachedCatalog;
}
