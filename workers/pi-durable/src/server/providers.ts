import type { CredentialStore } from "@earendil-works/pi-ai";
import { createModels, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";

import { OPENAI_CODEX_PROVIDER_ID, workersOpenAICodexOAuth } from "./openai-codex-oauth.ts";

function workersOpenAICodexProvider(): Provider {
  const base = openaiCodexProvider();
  return {
    ...base,
    auth: {
      oauth: workersOpenAICodexOAuth,
    },
  };
}

const providerFactories = [
  openaiProvider,
  workersOpenAICodexProvider,
  anthropicProvider,
  googleProvider,
  deepseekProvider,
  openrouterProvider,
] as const;

export const API_KEY_PROVIDER_IDS = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
] as const;

export const OAUTH_PROVIDER_IDS = [OPENAI_CODEX_PROVIDER_ID] as const;

export const SUPPORTED_PROVIDER_IDS = [
  "openai",
  OPENAI_CODEX_PROVIDER_ID,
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

export function getProviderAuthType(providerId: string): ProviderAuthType {
  return (OAUTH_PROVIDER_IDS as readonly string[]).includes(providerId) ? "oauth" : "api_key";
}

export function createProjectModels(credentials: CredentialStore): MutableModels {
  const models = createModels({ credentials });
  for (const factory of providerFactories) {
    models.setProvider(factory() as Provider);
  }
  return models;
}

export interface ProviderCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly authType: ProviderAuthType;
  readonly models: readonly {
    readonly id: string;
    readonly name: string;
  }[];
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
    authType: getProviderAuthType(provider.id),
    models: provider.getModels().map((model) => ({
      id: model.id,
      name: model.name,
    })),
  }));
  return cachedCatalog;
}
