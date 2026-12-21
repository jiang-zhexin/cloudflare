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
    description: "发起 HTTP 请求",
    defaultEnabled: true,
    defaultExposure: "codemode",
  },
  {
    id: "schedule",
    name: "schedule",
    description: "定时唤醒与条件监控",
    defaultEnabled: true,
    defaultExposure: "codemode",
  },
  {
    id: "read_conversation",
    name: "read_conversation",
    description: "读取当前会话历史与内联媒体",
    defaultEnabled: true,
    defaultExposure: "codemode",
  },
  {
    id: "share_file",
    name: "share_file",
    description: "发布工作区文件为可分享链接",
    defaultEnabled: true,
    defaultExposure: "codemode",
  },
] as const satisfies readonly BuiltinToolDefinition[];

export type BuiltinToolId = (typeof BUILTIN_TOOLS_CATALOG)[number]["id"];

export function isBuiltinToolId(id: string): id is BuiltinToolId {
  return BUILTIN_TOOLS_CATALOG.some((tool) => tool.id === id);
}

export function isBuiltinToolExposure(value: unknown): value is BuiltinToolExposure {
  return value === "direct" || value === "codemode";
}
