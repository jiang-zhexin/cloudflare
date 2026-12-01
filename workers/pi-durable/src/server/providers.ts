import type { CredentialStore } from "@earendil-works/pi-ai";
import { createModels, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";

const providerFactories = [
  openaiProvider,
  anthropicProvider,
  googleProvider,
  deepseekProvider,
  openrouterProvider,
] as const;

export const SUPPORTED_PROVIDER_IDS = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
] as const;

export type SupportedProviderId = (typeof SUPPORTED_PROVIDER_IDS)[number];

export function isSupportedProviderId(value: string): value is SupportedProviderId {
  return (SUPPORTED_PROVIDER_IDS as readonly string[]).includes(value);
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
    models: provider.getModels().map((model) => ({
      id: model.id,
      name: model.name,
    })),
  }));
  return cachedCatalog;
}
