import type { CredentialStore, ModelThinkingLevel } from "@earendil-works/pi-ai";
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

import { OPENAI_PROVIDER_ID, workersOpenAIChatGPTOAuth } from "./openai-chatgpt-oauth.ts";

function workersOpenAIProvider(): Provider {
  const base = openaiProvider();
  return {
    ...base,
    auth: {
      ...base.auth,
      oauth: workersOpenAIChatGPTOAuth,
    },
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

export function createProjectModels(credentials: CredentialStore): MutableModels {
  const models = createModels({ credentials });
  for (const factory of providerFactories) {
    models.setProvider(factory() as Provider);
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

export interface ProviderCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly authTypes: readonly ProviderAuthType[];
  readonly models: readonly ProviderModelCatalogEntry[];
}

let cachedCatalog: readonly ProviderCatalogEntry[] | undefined;

export function listProviderCatalog(): readonly ProviderCatalogEntry[] {
  if (cachedCatalog !== undefined) return cachedCatalog;
  const models = createModels();
  for (const factory of providerFactories) {
    models.setProvider(factory() as Provider);
  }
  cachedCatalog = models.getProviders().map((provider) => ({
    id: provider.id,
    name: provider.name,
    authTypes: getProviderAuthTypes(provider.id),
    models: provider.getModels().map((model) => ({
      id: model.id,
      name: model.name,
      reasoning: model.reasoning,
      thinkingLevels: getSupportedThinkingLevels(model),
      supportsImages: model.input.includes("image"),
      contextWindow: model.contextWindow,
    })),
  }));
  return cachedCatalog;
}
