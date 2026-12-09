import {
  ExecutionError,
  FileError,
  type ExecutionErrorCode,
  type FileErrorCode,
  type FileInfo,
  type LineScan,
  type ShellSpillOptions,
  type WatchTarget,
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

/**
 * Minimal RPC contract exposed by `UnkernelSandboxDurableObject`.
 * Works both over Cloudflare Durable Object RPC stubs and directly in-process.
 */
export interface UnkernelSandboxRpc {
  info(): Promise<SandboxInfo>;
  hasUserData(): Promise<boolean>;
  sync(): Promise<boolean>;
  stop(): Promise<void>;
  reset(): Promise<void>;
  destroy(): Promise<void>;

  readBinaryFile(path: string): Promise<SandboxResult<Uint8Array>>;
  writeFile(
    path: string,
    content: Uint8Array,
    options?: { readonly append?: boolean; readonly createParents?: boolean },
  ): Promise<SandboxResult<void>>;
  truncateFile(path: string, size: number): Promise<SandboxResult<void>>;
  flushFile(path: string): Promise<SandboxResult<void>>;
  flushDir(path: string): Promise<SandboxResult<void>>;
  renameFile(sourcePath: string, destinationPath: string): Promise<SandboxResult<void>>;
  fileInfo(path: string): Promise<SandboxResult<FileInfo>>;
  listDir(path: string): Promise<SandboxResult<FileInfo[]>>;
  listDirNames(path: string): Promise<SandboxResult<string[]>>;
  statBatch(dirPath: string, names: readonly string[]): Promise<SandboxResult<FileInfo[]>>;
  canonicalPath(path: string): Promise<SandboxResult<string>>;
  createDir(path: string, recursive: boolean): Promise<SandboxResult<void>>;
  remove(path: string, recursive: boolean, force: boolean): Promise<SandboxResult<void>>;
  createTempDir(prefix?: string): Promise<SandboxResult<string>>;
  createTempFile(prefix?: string, suffix?: string): Promise<SandboxResult<string>>;

  openBinaryReader(
    path: string,
    noFollow: boolean,
  ): Promise<SandboxResult<SandboxOpenReaderResult>>;
  readerInfo(readerId: string): Promise<SandboxResult<FileInfo>>;
  readerRead(readerId: string, offset: number, length: number): Promise<SandboxResult<Uint8Array>>;
  readerScanLines(
    readerId: string,
    startLine: number,
    endLine?: number,
  ): Promise<SandboxResult<LineScan>>;
  readerClose(readerId: string): Promise<void>;

  watchSnapshot(targets: readonly WatchTarget[]): Promise<SandboxResult<SandboxWatchSnapshot>>;

  exec(
    request: SandboxExecRequest,
    onOutput?: SandboxOutputCallback,
  ): Promise<SandboxResult<SandboxExecResult, SandboxExecutionErrorData>>;
  killExec(execId: string): Promise<void>;
}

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

export function reviveFileError(error: SandboxFileErrorData): FileError {
  return new FileError(error.code, error.message, error.path);
}

export function reviveExecutionError(error: SandboxExecutionErrorData): ExecutionError {
  const revived = new ExecutionError(error.code, error.message);
  if (error.spillPath !== undefined) {
    revived.spillPath = error.spillPath;
  }
  return revived;
}
