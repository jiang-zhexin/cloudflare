import { posix } from "node:path";
import { fileURLToPath } from "node:url";

import type { Context } from "@earendil-works/chord/context";
import {
  err,
  ExecutionError,
  FileError,
  ok,
  StreamDecoder,
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  type FileChange,
  type FileInfo,
  type FileWatcher,
  type LineScan,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLine,
  type TextLineReader,
  type WatchTarget,
} from "@earendil-works/pi-durable/env";

type UnkernelSandboxStub = ReturnType<Env["UNKERNEL_SANDBOX"]["getByName"]>;
type RpcResult<Method extends "fileInfo" | "exec" | "watchSnapshot"> = Awaited<
  ReturnType<UnkernelSandboxStub[Method]>
>;
type SandboxFileErrorData = Extract<RpcResult<"fileInfo">, { ok: false }>["error"];
type SandboxExecutionErrorData = Extract<RpcResult<"exec">, { ok: false }>["error"];
type SandboxWatchSnapshot = Extract<RpcResult<"watchSnapshot">, { ok: true }>["value"];

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
const LINE_READ_CHUNK = 64 * 1024;
const DEFAULT_WATCH_INTERVAL_MS = 150;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface UnkernelExecutionEnvOptions {
  readonly sandbox: UnkernelSandboxStub;
  /** File namespace identifier (e.g. `unkernel:<sandboxId>`). */
  readonly id: string;
  /** Initial working directory inside the guest. Default `/home/user/workspace`. */
  readonly cwd?: string;
  /** Home directory used for `~` expansion. Default `/home/user`. */
  readonly home?: string;
  /** Base environment variables merged when `inheritEnv !== false`. */
  readonly shellEnv?: Readonly<Record<string, string>>;
  /** Polling interval for `watch()` in milliseconds. Default `150`. */
  readonly watchIntervalMs?: number;
}

function abortFileResult(
  signal: AbortSignal | undefined,
  path?: string,
): Result<never, FileError> | undefined {
  if (!signal?.aborted) return undefined;
  return err(new FileError("aborted", "Operation aborted", path));
}

function resolvePosixPath(cwd: string, home: string, input: string): string {
  let normalized = input;
  if (normalized === "~") {
    normalized = home;
  } else if (normalized.startsWith("~/")) {
    normalized = posix.join(home, normalized.slice(2));
  } else if (normalized.startsWith("file://")) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      // Keep malformed file URLs as ordinary paths.
    }
  }
  return posix.isAbsolute(normalized) ? posix.resolve(normalized) : posix.resolve(cwd, normalized);
}

function reviveFileError(error: SandboxFileErrorData): FileError {
  return new FileError(error.code, error.message, error.path);
}

function reviveExecutionError(error: SandboxExecutionErrorData): ExecutionError {
  const revived = new ExecutionError(error.code, error.message);
  if (error.spillPath !== undefined) {
    revived.spillPath = error.spillPath;
  }
  return revived;
}

function unwrapFileResult<T>(result: Result<T, SandboxFileErrorData>): Result<T, FileError> {
  return result.ok ? ok(result.value) : err(reviveFileError(result.error));
}

function unknownFileError(error: unknown, path?: string): FileError {
  if (error instanceof FileError) return error;
  const cause = error instanceof Error ? error : new Error(String(error));
  return new FileError("unknown", cause.message, path, cause);
}

class UnkernelBinaryReader implements BinaryReader {
  readonly #sandbox: UnkernelSandboxStub;
  readonly #readerId: string;
  readonly #path: string;
  #closed = false;

  constructor(sandbox: UnkernelSandboxStub, readerId: string, path: string) {
    this.#sandbox = sandbox;
    this.#readerId = readerId;
    this.#path = path;
  }

  async info(context: Context): Promise<Result<FileInfo, FileError>> {
    const aborted = abortFileResult(context.abortSignal, this.#path);
    if (aborted) return aborted;
    if (this.#closed) return err(new FileError("invalid", "Binary reader is closed", this.#path));
    try {
      const res = await this.#sandbox.readerInfo(this.#readerId);
      const afterAbort = abortFileResult(context.abortSignal, this.#path);
      if (afterAbort) return afterAbort;
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, this.#path));
    }
  }

  async read(
    offset: number,
    length: number,
    context: Context,
  ): Promise<Result<Uint8Array, FileError>> {
    const aborted = abortFileResult(context.abortSignal, this.#path);
    if (aborted) return aborted;
    if (this.#closed) return err(new FileError("invalid", "Binary reader is closed", this.#path));
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0
    ) {
      return err(
        new FileError(
          "invalid",
          "Offset and length must be non-negative safe integers",
          this.#path,
        ),
      );
    }
    try {
      const res = await this.#sandbox.readerRead(this.#readerId, offset, length);
      const afterAbort = abortFileResult(context.abortSignal, this.#path);
      if (afterAbort) return afterAbort;
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, this.#path));
    }
  }

  async scanLines(
    options: { startLine: number; endLine?: number },
    context: Context,
  ): Promise<Result<LineScan, FileError>> {
    const aborted = abortFileResult(context.abortSignal, this.#path);
    if (aborted) return aborted;
    if (this.#closed) return err(new FileError("invalid", "Binary reader is closed", this.#path));
    const { startLine, endLine } = options;
    if (
      !Number.isSafeInteger(startLine) ||
      startLine < 0 ||
      (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine <= startLine))
    ) {
      return err(new FileError("invalid", "Invalid line range", this.#path));
    }
    try {
      const res = await this.#sandbox.readerScanLines(this.#readerId, startLine, endLine);
      const afterAbort = abortFileResult(context.abortSignal, this.#path);
      if (afterAbort) return afterAbort;
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, this.#path));
    }
  }

  async close(_context: Context): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#sandbox.readerClose(this.#readerId).catch(() => undefined);
  }
}

class UnkernelTextLineReader implements TextLineReader {
  readonly #reader: BinaryReader;
  readonly #path: string;
  readonly #decoder = new StreamDecoder();
  #offset = 0;
  #buffered = "";
  #ended = false;
  #closed = false;

  constructor(reader: BinaryReader, path: string) {
    this.#reader = reader;
    this.#path = path;
  }

  async readLine(context: Context): Promise<Result<TextLine | undefined, FileError>> {
    const aborted = abortFileResult(context.abortSignal, this.#path);
    if (aborted) return aborted;
    if (this.#closed) {
      return err(new FileError("invalid", "Text line reader is closed", this.#path));
    }
    let newline = this.#buffered.indexOf("\n");
    while (newline === -1 && !this.#ended) {
      const readRes = await this.#reader.read(this.#offset, LINE_READ_CHUNK, context);
      if (!readRes.ok) return readRes;
      const bytes = readRes.value;
      this.#offset += bytes.length;
      this.#ended = bytes.length === 0;
      const text = this.#ended ? this.#decoder.decode() : this.#decoder.decode(bytes);
      const found = text.indexOf("\n");
      if (found !== -1) newline = this.#buffered.length + found;
      this.#buffered += text;
    }
    if (newline !== -1) {
      const text = this.#buffered.slice(0, newline);
      this.#buffered = this.#buffered.slice(newline + 1);
      return ok({ text, terminated: true });
    }
    if (this.#buffered.length === 0) return ok(undefined);
    const text = this.#buffered;
    this.#buffered = "";
    return ok({ text, terminated: false });
  }

  async close(context: Context): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#buffered = "";
    await this.#reader.close(context);
  }
}

class UnkernelDirReader implements DirReader {
  readonly #sandbox: UnkernelSandboxStub;
  readonly #path: string;
  readonly #names: readonly string[];
  #cursor = 0;
  #closed = false;

  constructor(sandbox: UnkernelSandboxStub, path: string, names: readonly string[]) {
    this.#sandbox = sandbox;
    this.#path = path;
    this.#names = names;
  }

  async next(
    maxEntries: number,
    context: Context,
  ): Promise<Result<{ entries: FileInfo[]; done: boolean }, FileError>> {
    const aborted = abortFileResult(context.abortSignal, this.#path);
    if (aborted) return aborted;
    if (this.#closed) {
      return err(new FileError("invalid", "Directory reader is closed", this.#path));
    }
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
      return err(
        new FileError("invalid", "maxEntries must be a positive safe integer", this.#path),
      );
    }

    const entries: FileInfo[] = [];
    try {
      while (this.#cursor < this.#names.length && entries.length < maxEntries) {
        const loopAbort = abortFileResult(context.abortSignal, this.#path);
        if (loopAbort) return loopAbort;
        const take = maxEntries - entries.length;
        const batch = this.#names.slice(this.#cursor, this.#cursor + take);
        this.#cursor += batch.length;
        const res = await this.#sandbox.statBatch(this.#path, batch);
        if (!res.ok) return err(reviveFileError(res.error));
        entries.push(...res.value);
      }
      return ok({ entries, done: this.#cursor >= this.#names.length });
    } catch (error) {
      return err(unknownFileError(error, this.#path));
    }
  }

  async close(_context: Context): Promise<void> {
    this.#closed = true;
  }
}

function diffWatchSnapshots(prev: SandboxWatchSnapshot, next: SandboxWatchSnapshot): string[] {
  const changed: string[] = [];
  for (const [path, sig] of Object.entries(next)) {
    if (prev[path] !== sig) changed.push(path);
  }
  for (const path of Object.keys(prev)) {
    if (!(path in next)) changed.push(path);
  }
  return changed;
}

class UnkernelPollingWatcher implements FileWatcher {
  readonly mode = "polling" as const;
  readonly #sandbox: UnkernelSandboxStub;
  readonly #targets: readonly WatchTarget[];
  readonly #onChange: (change: FileChange) => void;
  readonly #intervalMs: number;
  #snapshot: SandboxWatchSnapshot;
  #stopped = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #inFlight: Promise<void> | undefined;

  constructor(
    sandbox: UnkernelSandboxStub,
    targets: readonly WatchTarget[],
    initialSnapshot: SandboxWatchSnapshot,
    onChange: (change: FileChange) => void,
    intervalMs: number,
  ) {
    this.#sandbox = sandbox;
    this.#targets = targets;
    this.#snapshot = initialSnapshot;
    this.#onChange = onChange;
    this.#intervalMs = intervalMs;
    this.#schedule();
  }

  #schedule(): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#stopped) return;
      this.#inFlight = this.#poll().finally(() => {
        this.#inFlight = undefined;
        this.#schedule();
      });
    }, this.#intervalMs);
  }

  async #poll(): Promise<void> {
    try {
      const res = await this.#sandbox.watchSnapshot(this.#targets);
      if (this.#stopped) return;
      if (!res.ok) {
        this.#stopped = true;
        this.#onChange({ kind: "failed", error: reviveFileError(res.error) });
        return;
      }
      const changed = diffWatchSnapshots(this.#snapshot, res.value);
      this.#snapshot = res.value;
      if (changed.length > 0 && !this.#stopped) {
        this.#onChange({ kind: "paths", paths: changed });
      }
    } catch (error) {
      if (this.#stopped) return;
      this.#stopped = true;
      this.#onChange({ kind: "failed", error: unknownFileError(error) });
    }
  }

  async stop(_context: Context): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#inFlight !== undefined) {
      await this.#inFlight.catch(() => undefined);
    }
  }
}

/**
 * Full `@earendil-works/pi-durable/env` `ExecutionEnv` backed by an `UnkernelSandbox` Durable Object stub.
 */
export class UnkernelExecutionEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;
  readonly #sandbox: UnkernelSandboxStub;
  readonly #home: string;
  readonly #shellEnv: Readonly<Record<string, string>>;
  readonly #watchIntervalMs: number;
  readonly #activeExecs = new Set<string>();

  constructor(options: UnkernelExecutionEnvOptions) {
    this.id = options.id;
    this.cwd = options.cwd ?? "/home/user/workspace";
    this.#sandbox = options.sandbox;
    this.#home = options.home ?? "/home/user";
    this.#shellEnv = options.shellEnv ?? {};
    this.#watchIntervalMs = options.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
  }

  #resolve(path: string): string {
    return resolvePosixPath(this.cwd, this.#home, path);
  }

  async absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
    const aborted = abortFileResult(context.abortSignal, path);
    if (aborted) return aborted;
    return ok(this.#resolve(path));
  }

  async joinPath(parts: string[], context: Context): Promise<Result<string, FileError>> {
    const aborted = abortFileResult(context.abortSignal);
    if (aborted) return aborted;
    return ok(posix.join(...parts));
  }

  async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.readBinaryFile(resolved);
      const afterAbort = abortFileResult(context.abortSignal, resolved);
      if (afterAbort) return afterAbort;
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    const res = await this.readBinaryFile(path, context);
    if (!res.ok) return res;
    return ok(textDecoder.decode(res.value));
  }

  async openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.openBinaryReader(resolved, options?.noFollow === true);
      if (!res.ok) return err(reviveFileError(res.error));
      const afterAbort = abortFileResult(context.abortSignal, resolved);
      if (afterAbort) {
        await this.#sandbox.readerClose(res.value.readerId).catch(() => undefined);
        return afterAbort;
      }
      return ok(new UnkernelBinaryReader(this.#sandbox, res.value.readerId, res.value.path));
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async openTextLineReader(
    path: string,
    context: Context,
  ): Promise<Result<TextLineReader, FileError>> {
    const resolved = this.#resolve(path);
    const opened = await this.openBinaryReader(resolved, undefined, context);
    if (!opened.ok) return opened;
    return ok(new UnkernelTextLineReader(opened.value, resolved));
  }

  async readTextLines(
    path: string,
    options: { maxLines?: number } | undefined,
    context: Context,
  ): Promise<Result<string[], FileError>> {
    if (options?.maxLines !== undefined && options.maxLines <= 0) return ok([]);
    const opened = await this.openTextLineReader(path, context);
    if (!opened.ok) return opened;
    const lines: string[] = [];
    try {
      while (options?.maxLines === undefined || lines.length < options.maxLines) {
        const line = await opened.value.readLine(context);
        if (!line.ok) return line;
        if (line.value === undefined) break;
        lines.push(line.value.text);
      }
      return ok(lines);
    } finally {
      await opened.value.close(context);
    }
  }

  async writeFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    const bytes = typeof content === "string" ? textEncoder.encode(content) : content;
    try {
      const res = await this.#sandbox.writeFile(resolved, bytes, {
        append: false,
        createParents: true,
      });
      const afterAbort = abortFileResult(context.abortSignal, resolved);
      if (afterAbort) return afterAbort;
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async appendFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    const bytes = typeof content === "string" ? textEncoder.encode(content) : content;
    try {
      const res = await this.#sandbox.writeFile(resolved, bytes, {
        append: true,
        createParents: true,
      });
      const afterAbort = abortFileResult(context.abortSignal, resolved);
      if (afterAbort) return afterAbort;
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async truncateFile(
    path: string,
    size: number,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    if (!Number.isSafeInteger(size) || size < 0) {
      return err(
        new FileError("invalid", "File size must be a non-negative safe integer", resolved),
      );
    }
    try {
      const res = await this.#sandbox.truncateFile(resolved, size);
      const afterAbort = abortFileResult(context.abortSignal, resolved);
      if (afterAbort) return afterAbort;
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.flushFile(resolved);
      const afterAbort = abortFileResult(context.abortSignal, resolved);
      if (afterAbort) return afterAbort;
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async flushDir(path: string, context: Context): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.flushDir(resolved);
      const afterAbort = abortFileResult(context.abortSignal, resolved);
      if (afterAbort) return afterAbort;
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async renameFile(
    sourcePath: string,
    destinationPath: string,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const source = this.#resolve(sourcePath);
    const destination = this.#resolve(destinationPath);
    const aborted = abortFileResult(context.abortSignal, destination);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.renameFile(source, destination);
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, source));
    }
  }

  async fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.fileInfo(resolved);
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.listDir(resolved);
      const afterAbort = abortFileResult(context.abortSignal, resolved);
      if (afterAbort) return afterAbort;
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.listDirNames(resolved);
      if (!res.ok) return err(reviveFileError(res.error));
      const afterAbort = abortFileResult(context.abortSignal, resolved);
      if (afterAbort) return afterAbort;
      return ok(new UnkernelDirReader(this.#sandbox, resolved, res.value));
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async watch(
    targets: readonly WatchTarget[],
    onChange: (change: FileChange) => void,
    context: Context,
  ): Promise<Result<FileWatcher, FileError>> {
    const aborted = abortFileResult(context.abortSignal);
    if (aborted) return aborted;
    const resolvedTargets: WatchTarget[] = targets.map((target) => ({
      ...target,
      path: this.#resolve(target.path),
    }));
    try {
      const baseline = await this.#sandbox.watchSnapshot(resolvedTargets);
      if (!baseline.ok) return err(reviveFileError(baseline.error));
      const afterAbort = abortFileResult(context.abortSignal);
      if (afterAbort) return afterAbort;
      return ok(
        new UnkernelPollingWatcher(
          this.#sandbox,
          resolvedTargets,
          baseline.value,
          onChange,
          this.#watchIntervalMs,
        ),
      );
    } catch (error) {
      return err(unknownFileError(error));
    }
  }

  async canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.canonicalPath(resolved);
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
    const info = await this.fileInfo(path, context);
    if (info.ok) return ok(true);
    if (info.error.code === "not_found") return ok(false);
    return err(info.error);
  }

  async createDir(
    path: string,
    options: { recursive?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.createDir(resolved, options?.recursive ?? true);
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async remove(
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    const aborted = abortFileResult(context.abortSignal, resolved);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.remove(
        resolved,
        options?.recursive ?? false,
        options?.force ?? false,
      );
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error, resolved));
    }
  }

  async createTempDir(
    prefix: string | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    const aborted = abortFileResult(context.abortSignal);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.createTempDir(prefix);
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error));
    }
  }

  async createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    const aborted = abortFileResult(context.abortSignal);
    if (aborted) return aborted;
    try {
      const res = await this.#sandbox.createTempFile(options?.prefix, options?.suffix);
      return unwrapFileResult(res);
    } catch (error) {
      return err(unknownFileError(error));
    }
  }

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const signal = context.abortSignal;
    if (signal?.aborted) {
      return err(new ExecutionError("aborted", "aborted"));
    }

    const timeout = options?.timeout;
    let timeoutMs: number | undefined;
    if (timeout !== undefined) {
      if (!Number.isFinite(timeout) || timeout <= 0) {
        return err(
          new ExecutionError("timeout", "Invalid timeout: must be a finite number of seconds"),
        );
      }
      timeoutMs = timeout * 1000;
      if (timeoutMs > MAX_TIMEOUT_MS) {
        return err(
          new ExecutionError(
            "timeout",
            `Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`,
          ),
        );
      }
    }

    const cwd = options?.cwd !== undefined ? this.#resolve(options.cwd) : this.cwd;
    const inheritEnv = options?.inheritEnv ?? true;
    const mergedEnv: Record<string, string> = inheritEnv
      ? { ...this.#shellEnv, ...options?.env }
      : { ...options?.env };
    const hasEnv = Object.keys(mergedEnv).length > 0;

    const execId = crypto.randomUUID();
    this.#activeExecs.add(execId);

    const stdoutDecoder = new StreamDecoder();
    const stderrDecoder = new StreamDecoder();
    let callbackError: ExecutionError | undefined;
    let clientAborted = false;

    const emit = (stream: "stdout" | "stderr", text: string) => {
      if (text === "" || options?.onOutput === undefined || callbackError !== undefined) return;
      try {
        options.onOutput(text, context, { stream });
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        callbackError = new ExecutionError("callback_error", cause.message, cause);
        void this.#sandbox.killExec(execId).catch(() => undefined);
      }
    };

    const onAbort = () => {
      clientAborted = true;
      void this.#sandbox.killExec(execId).catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const onOutput =
        options?.onOutput === undefined
          ? undefined
          : (stream: "stdout" | "stderr", chunk: Uint8Array) => {
              const decoder = stream === "stdout" ? stdoutDecoder : stderrDecoder;
              emit(stream, decoder.decode(chunk));
            };

      const res = await this.#sandbox.exec(
        {
          execId,
          command,
          cwd,
          inheritEnv,
          ...(hasEnv ? { env: mergedEnv } : {}),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(options?.spill === undefined ? {} : { spill: options.spill }),
        },
        onOutput,
      );

      emit("stdout", stdoutDecoder.decode());
      emit("stderr", stderrDecoder.decode());

      if (callbackError !== undefined) {
        return err(callbackError);
      }
      if (!res.ok) {
        if (res.error.code === "timeout") {
          const failure = new ExecutionError("timeout", `timeout:${timeout}`);
          if (res.error.spillPath !== undefined) failure.spillPath = res.error.spillPath;
          return err(failure);
        }
        return err(reviveExecutionError(res.error));
      }
      if (clientAborted) {
        const failure = new ExecutionError("aborted", "aborted");
        if (res.value.spillPath !== undefined) failure.spillPath = res.value.spillPath;
        return err(failure);
      }
      return ok(res.value);
    } catch (error) {
      if (callbackError !== undefined) return err(callbackError);
      if (clientAborted) return err(new ExecutionError("aborted", "aborted"));
      const cause = error instanceof Error ? error : new Error(String(error));
      return err(new ExecutionError("unknown", cause.message, cause));
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.#activeExecs.delete(execId);
    }
  }

  async cleanup(_context: Context): Promise<void> {
    const ids = [...this.#activeExecs];
    this.#activeExecs.clear();
    await Promise.allSettled(ids.map((id) => this.#sandbox.killExec(id)));
  }
}

export function createUnkernelExecutionEnv(
  options: UnkernelExecutionEnvOptions,
): UnkernelExecutionEnv {
  return new UnkernelExecutionEnv(options);
}
