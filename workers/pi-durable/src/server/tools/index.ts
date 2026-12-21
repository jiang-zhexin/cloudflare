import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

import type { ResolvedConversationEnv } from "@/server/env/client.ts";
import {
  BUILTIN_TOOLS_CATALOG,
  isBuiltinToolExposure,
  type BuiltinToolConfig,
  type BuiltinToolId,
} from "@/shared/builtin-tools.ts";

import { createFetchTool } from "./fetch.ts";
import { createReadConversationTool } from "./read-conversation.ts";
import { createScheduleTool, type ScheduleRunnerTaskType } from "./schedule/index.ts";
import { createShareFileTool } from "./share-file.ts";

export type BuiltinToolSettingsMap = Readonly<Record<string, BuiltinToolConfig>>;

export const BUILTIN_EXTENSION_PREFIX = "builtin:";

export function defaultBuiltinToolConfig(id: BuiltinToolId): BuiltinToolConfig {
  const item = BUILTIN_TOOLS_CATALOG.find((tool) => tool.id === id);
  if (item === undefined) {
    return { enabled: false, exposure: "codemode" };
  }
  return { enabled: item.defaultEnabled, exposure: item.defaultExposure };
}

export function resolveBuiltinToolConfig(
  id: BuiltinToolId,
  overrides?: BuiltinToolSettingsMap,
): BuiltinToolConfig {
  const override = overrides?.[id];
  const defaults = defaultBuiltinToolConfig(id);
  if (override === undefined) return defaults;
  return {
    enabled: typeof override.enabled === "boolean" ? override.enabled : defaults.enabled,
    exposure: isBuiltinToolExposure(override.exposure) ? override.exposure : defaults.exposure,
  };
}

export function resolveAllBuiltinToolSettings(
  overrides?: BuiltinToolSettingsMap,
): Record<BuiltinToolId, BuiltinToolConfig> {
  const resolved = {} as Record<BuiltinToolId, BuiltinToolConfig>;
  for (const item of BUILTIN_TOOLS_CATALOG) {
    resolved[item.id] = resolveBuiltinToolConfig(item.id, overrides);
  }
  return resolved;
}

/**
 * Normalize stored built-in tool overrides into a sparse map containing only valid IDs
 * whose values differ from defaults. Returns `undefined` when all tools match defaults.
 */
export function normalizeBuiltinToolOverrides(
  raw: Readonly<Record<string, Partial<BuiltinToolConfig>>> | undefined,
): BuiltinToolSettingsMap | undefined {
  if (raw === undefined) return undefined;
  const normalized: Record<string, BuiltinToolConfig> = {};
  for (const item of BUILTIN_TOOLS_CATALOG) {
    const entry = raw[item.id];
    if (entry === undefined) continue;
    const enabled = typeof entry.enabled === "boolean" ? entry.enabled : item.defaultEnabled;
    const exposure = isBuiltinToolExposure(entry.exposure) ? entry.exposure : item.defaultExposure;
    if (enabled !== item.defaultEnabled || exposure !== item.defaultExposure) {
      normalized[item.id] = { enabled, exposure };
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function buildBuiltinExtensionName(id: BuiltinToolId): string {
  return `${BUILTIN_EXTENSION_PREFIX}${id}`;
}

export interface ProjectBuiltinExtensionDeps {
  readonly schedule?: {
    readonly sandbox: CodemodeSandboxBase;
    readonly runnerTask: ScheduleRunnerTaskType;
  };
  readonly media?: {
    readonly getProjectId: () => string | undefined;
    readonly mediaKey: CryptoKey;
    readonly getEnvMeta: (env: ExecutionEnv) => ResolvedConversationEnv | undefined;
  };
}

export function buildProjectBuiltinExtensions(
  overrides?: BuiltinToolSettingsMap,
  deps?: ProjectBuiltinExtensionDeps,
): readonly Extension[] {
  const extensions: Extension[] = [];
  for (const item of BUILTIN_TOOLS_CATALOG) {
    const config = resolveBuiltinToolConfig(item.id, overrides);
    if (!config.enabled) continue;

    switch (item.id) {
      case "fetch":
        extensions.push(
          defineExtension({
            name: buildBuiltinExtensionName(item.id),
            tools: [createFetchTool(config.exposure)],
          }),
        );
        break;
      case "schedule":
        if (deps?.schedule !== undefined) {
          extensions.push(
            defineExtension({
              name: buildBuiltinExtensionName(item.id),
              tools: [
                createScheduleTool({
                  exposure: config.exposure,
                  sandbox: deps.schedule.sandbox,
                  runnerTask: deps.schedule.runnerTask,
                }),
              ],
            }),
          );
        }
        break;
      case "read_conversation":
        if (deps?.media !== undefined) {
          extensions.push(
            defineExtension({
              name: buildBuiltinExtensionName(item.id),
              tools: [
                createReadConversationTool({
                  exposure: config.exposure,
                  getProjectId: deps.media.getProjectId,
                  mediaKey: deps.media.mediaKey,
                }),
              ],
            }),
          );
        }
        break;
      case "share_file":
        if (deps?.media !== undefined) {
          extensions.push(
            defineExtension({
              name: buildBuiltinExtensionName(item.id),
              tools: [
                createShareFileTool({
                  exposure: config.exposure,
                  getProjectId: deps.media.getProjectId,
                  mediaKey: deps.media.mediaKey,
                  getEnvMeta: deps.media.getEnvMeta,
                }),
              ],
            }),
          );
        }
        break;
    }
  }
  return extensions;
}
