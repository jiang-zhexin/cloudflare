export type BuiltinToolExposure = "direct" | "codemode";

export interface BuiltinToolConfig {
  readonly enabled: boolean;
  readonly exposure: BuiltinToolExposure;
}

interface BuiltinToolDefinition {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly defaultEnabled: boolean;
  readonly defaultExposure: BuiltinToolExposure;
}

export const BUILTIN_TOOLS_CATALOG = [
  {
    id: "fetch",
    name: "fetch",
    description: "Fetch API 工具。",
    defaultEnabled: true,
    defaultExposure: "direct",
  },
  {
    id: "schedule",
    name: "schedule",
    description: "定时唤醒工作流的工具。",
    defaultEnabled: true,
    defaultExposure: "direct",
  },
] as const satisfies readonly BuiltinToolDefinition[];

export type BuiltinToolId = (typeof BUILTIN_TOOLS_CATALOG)[number]["id"];

export function isBuiltinToolId(id: string): id is BuiltinToolId {
  return BUILTIN_TOOLS_CATALOG.some((tool) => tool.id === id);
}

export function isBuiltinToolExposure(value: unknown): value is BuiltinToolExposure {
  return value === "direct" || value === "codemode";
}
