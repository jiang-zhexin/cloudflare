import {
  normalizeScopedModelType,
  THINKING_LEVELS,
  type ScopedModelRef,
  type ScopedModelType,
  type ThinkingLevel,
} from "@/shared/protocol.ts";

import type { ModelRef, ProjectDetail, ProviderCatalogItem } from "./api.ts";

export const MODEL_VALUE_SEP = "::";

export type ProviderModelItem = ProviderCatalogItem["models"][number];

export interface SettingsModelItem {
  readonly id: string;
  readonly name: string;
  readonly reasoning?: boolean;
  readonly supportsImages: boolean;
  readonly contextWindow?: number;
}

export interface SettingsProviderModels {
  readonly provider: ProviderCatalogItem;
  readonly models: readonly SettingsModelItem[];
}

export interface ScopedProviderModels {
  readonly provider: ProviderCatalogItem;
  readonly models: readonly ProviderModelItem[];
}

export interface ResolvedDefaultModel {
  readonly model: ModelRef;
  readonly isExplicit: boolean;
}

export function encodeModelKey(provider: string, modelId: string): string {
  return `${provider}${MODEL_VALUE_SEP}${modelId}`;
}

export function decodeModelKey(value: string): ModelRef | null {
  const idx = value.indexOf(MODEL_VALUE_SEP);
  if (idx <= 0) return null;
  return {
    provider: value.slice(0, idx) as ModelRef["provider"],
    modelId: value.slice(idx + MODEL_VALUE_SEP.length),
  };
}

export function compareModelRefs(
  a: { readonly provider: string; readonly modelId: string },
  b: { readonly provider: string; readonly modelId: string },
): number {
  const keyA = `${a.provider}/${a.modelId}`;
  const keyB = `${b.provider}/${b.modelId}`;
  if (keyA < keyB) return -1;
  if (keyA > keyB) return 1;
  return 0;
}

export function buildEnabledModelSet(
  enabledModels: readonly ScopedModelRef[] | undefined,
  type: ScopedModelType = "chat",
): Set<string> | null {
  if (enabledModels === undefined || enabledModels.length === 0) return null;
  const result = new Set<string>();
  for (const item of enabledModels) {
    if (normalizeScopedModelType(item.type) === type) {
      result.add(encodeModelKey(item.provider, item.modelId));
    }
  }
  return result;
}

export function isModelEnabledInSet(
  enabledSet: ReadonlySet<string> | null,
  providerId: string,
  modelId: string,
): boolean {
  if (enabledSet === null) return true;
  return enabledSet.has(encodeModelKey(providerId, modelId));
}

export function getCatalogModelsForType(
  provider: ProviderCatalogItem,
  type: ScopedModelType,
): readonly SettingsModelItem[] {
  if (type === "chat") return provider.models;
  if (type === "classifier") return provider.classifierModels;
  return provider.imageModels;
}

export function getBoundProjectProviders(
  providers: readonly ProviderCatalogItem[],
  detail: ProjectDetail | null,
): readonly ProviderCatalogItem[] {
  if (!detail) return [];
  const boundProviders = new Set(detail.credentials.map((item) => item.provider));
  return providers.filter((provider) => boundProviders.has(provider.id));
}

export function getBoundProjectProvidersForType(
  providers: readonly ProviderCatalogItem[],
  detail: ProjectDetail | null,
  type: ScopedModelType,
): readonly SettingsProviderModels[] {
  if (!detail) return [];
  const credByProvider = new Map(detail.credentials.map((item) => [item.provider, item]));
  const result: SettingsProviderModels[] = [];
  for (const provider of providers) {
    const cred = credByProvider.get(provider.id);
    if (cred === undefined) continue;
    if (type === "chat") {
      if (provider.models.length > 0) {
        result.push({ provider, models: provider.models });
      }
      continue;
    }
    const rawModels = type === "classifier" ? provider.classifierModels : provider.imageModels;
    const filtered =
      cred.authType === "oauth" ? rawModels.filter((model) => model.oauthSupported) : rawModels;
    if (filtered.length > 0) {
      result.push({ provider, models: filtered });
    }
  }
  return result;
}

export function getAvailableProjectProviders(
  providers: readonly ProviderCatalogItem[],
  detail: ProjectDetail | null,
): readonly ScopedProviderModels[] {
  if (!detail) return [];
  const boundProviders = new Set(detail.credentials.map((item) => item.provider));
  const enabledSet = buildEnabledModelSet(detail.settings.enabledModels);

  const result: ScopedProviderModels[] = [];
  for (const provider of providers) {
    if (!boundProviders.has(provider.id)) continue;
    const models =
      enabledSet === null
        ? provider.models
        : provider.models.filter((model) => enabledSet.has(encodeModelKey(provider.id, model.id)));
    if (models.length === 0) continue;
    result.push({ provider, models });
  }
  return result;
}

export function findFirstAlphabeticalModel(
  groups: readonly ScopedProviderModels[],
): ModelRef | undefined {
  let first: ModelRef | undefined;
  for (const { provider, models } of groups) {
    for (const model of models) {
      const candidate: ModelRef = {
        provider: provider.id as ModelRef["provider"],
        modelId: model.id,
      };
      if (first === undefined || compareModelRefs(candidate, first) < 0) {
        first = candidate;
      }
    }
  }
  return first;
}

export function resolveDefaultProjectModel(
  providers: readonly ProviderCatalogItem[],
  detail: ProjectDetail | null,
): ResolvedDefaultModel | undefined {
  if (!detail) return undefined;
  const boundProviders = new Set(detail.credentials.map((item) => item.provider));
  const enabledSet = buildEnabledModelSet(detail.settings.enabledModels);
  const explicit = detail.settings.defaultModel;
  if (
    explicit !== undefined &&
    boundProviders.has(explicit.provider) &&
    isModelEnabledInSet(enabledSet, explicit.provider, explicit.modelId)
  ) {
    return {
      model: {
        provider: explicit.provider as ModelRef["provider"],
        modelId: explicit.modelId,
      },
      isExplicit: true,
    };
  }

  const available = getAvailableProjectProviders(providers, detail);
  const fallback = findFirstAlphabeticalModel(available);
  if (fallback === undefined) return undefined;
  return { model: fallback, isExplicit: false };
}

export function findCatalogModel(
  providers: readonly ProviderCatalogItem[],
  providerId: string,
  modelId: string,
): { readonly provider: ProviderCatalogItem; readonly model: ProviderModelItem } | null {
  const provider = providers.find((item) => item.id === providerId);
  if (!provider) return null;
  const model = provider.models.find((item) => item.id === modelId);
  if (!model) return null;
  return { provider, model };
}

export function modelSupportsImages(
  providers: readonly ProviderCatalogItem[],
  modelRef: { readonly provider: string; readonly modelId: string } | undefined,
): boolean {
  if (modelRef === undefined) return false;
  const found = findCatalogModel(providers, modelRef.provider, modelRef.modelId);
  return found?.model.supportsImages ?? false;
}

export function getModelThinkingLevels(
  providers: readonly ProviderCatalogItem[],
  modelRef: { readonly provider: string; readonly modelId: string } | undefined,
): readonly ThinkingLevel[] {
  if (modelRef === undefined) return ["off"];
  const found = findCatalogModel(providers, modelRef.provider, modelRef.modelId);
  const levels = found?.model.thinkingLevels;
  if (!levels || levels.length === 0) return ["off"];
  return levels;
}

export function clampThinkingLevelForLevels(
  availableLevels: readonly ThinkingLevel[],
  requested: ThinkingLevel,
): ThinkingLevel {
  if (availableLevels.includes(requested)) return requested;
  const requestedIndex = THINKING_LEVELS.indexOf(requested);
  if (requestedIndex === -1) return availableLevels[0] ?? "off";
  for (let i = requestedIndex; i < THINKING_LEVELS.length; i += 1) {
    const candidate = THINKING_LEVELS[i];
    if (candidate !== undefined && availableLevels.includes(candidate)) {
      return candidate;
    }
  }
  for (let i = requestedIndex - 1; i >= 0; i -= 1) {
    const candidate = THINKING_LEVELS[i];
    if (candidate !== undefined && availableLevels.includes(candidate)) {
      return candidate;
    }
  }
  return availableLevels[0] ?? "off";
}

export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return Number.isInteger(millions)
      ? `${millions}M`
      : `${millions.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}
