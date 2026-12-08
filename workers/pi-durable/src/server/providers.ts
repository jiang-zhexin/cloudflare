import type {
  Api,
  ApiStreamOptions,
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierOptions,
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
  ModelThinkingLevel,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createModels,
  getSupportedThinkingLevels,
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

export interface ProviderModelCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly reasoning: boolean;
  readonly thinkingLevels: readonly ModelThinkingLevel[];
  readonly supportsImages: boolean;
  readonly contextWindow: number;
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
}

let cachedCatalog: readonly ProviderCatalogEntry[] | undefined;

export function listProviderCatalog(): readonly ProviderCatalogEntry[] {
  if (cachedCatalog !== undefined) return cachedCatalog;
  cachedCatalog = providerFactories.map((factory) => {
    const provider = factory() as Provider;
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
    };
  });
  return cachedCatalog;
}
