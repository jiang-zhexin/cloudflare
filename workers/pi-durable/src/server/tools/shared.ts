import type { BuiltinToolExposure } from "@/shared/builtin-tools.ts";

export function callersForExposure(exposure: BuiltinToolExposure): readonly ("model" | "tools")[] {
  return exposure === "direct" ? ["model", "tools"] : ["tools"];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
