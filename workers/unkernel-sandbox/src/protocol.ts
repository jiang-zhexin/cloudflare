import type {
  ExecutionErrorCode,
  FileErrorCode,
  ShellSpillOptions,
} from "@earendil-works/pi-durable/env";

export interface SandboxFileErrorData {
  readonly code: FileErrorCode;
  readonly message: string;
  readonly path?: string;
}

export interface SandboxExecutionErrorData {
  readonly code: ExecutionErrorCode;
  readonly message: string;
  readonly spillPath?: string;
}

export type SandboxResult<TValue, TError = SandboxFileErrorData> =
  | { readonly ok: true; readonly value: TValue }
  | { readonly ok: false; readonly error: TError };

export interface SandboxInfo {
  readonly os: "linux";
  readonly arch: "arm64";
  readonly home: string;
  readonly tmpdir: string;
  readonly cwd: string;
  readonly memoryMiB: number;
}

export interface SandboxExecRequest {
  readonly execId: string;
  readonly command: string | readonly string[];
  readonly cwd: string;
  readonly env?: Record<string, string>;
  readonly inheritEnv?: boolean;
  readonly timeoutMs?: number;
  readonly spill?: ShellSpillOptions;
}

export interface SandboxExecResult {
  readonly exitCode: number;
  readonly spillPath?: string;
}

export type SandboxOutputCallback = (
  stream: "stdout" | "stderr",
  chunk: Uint8Array,
) => void | Promise<void>;

export interface SandboxOpenReaderResult {
  readonly readerId: string;
  readonly path: string;
}

/** Map of absolute guest path -> fingerprint string for polling watch diffs. */
export type SandboxWatchSnapshot = Record<string, string>;

export function sandboxOk<TValue>(value: TValue): SandboxResult<TValue, never> {
  return { ok: true, value };
}

export function sandboxFileErr(
  code: FileErrorCode,
  message: string,
  path?: string,
): SandboxResult<never, SandboxFileErrorData> {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(path === undefined ? {} : { path }),
    },
  };
}

export function sandboxExecErr(
  code: ExecutionErrorCode,
  message: string,
  spillPath?: string,
): SandboxResult<never, SandboxExecutionErrorData> {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(spillPath === undefined ? {} : { spillPath }),
    },
  };
}
