import { posix } from "node:path";

import {
  LineScanner,
  type FileErrorCode,
  type FileInfo,
  type FileKind,
  type LineScan,
  type WatchTarget,
} from "@earendil-works/pi-durable/env";
import { PtyError, type KernelInstance, type Subprocess } from "unkernel/web";

import {
  sandboxExecErr,
  sandboxFileErr,
  sandboxOk,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutionErrorData,
  type SandboxFileErrorData,
  type SandboxOpenReaderResult,
  type SandboxOutputCallback,
  type SandboxResult,
  type SandboxWatchSnapshot,
} from "./protocol.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

interface OpenReaderHandle {
  readonly proc: Subprocess;
  readonly stdinWriter: WritableStreamDefaultWriter<Uint8Array | string>;
  readonly fdPath: string;
  readonly path: string;
  closed: boolean;
}

interface ActiveExecHandle {
  readonly proc: Subprocess;
  killed: boolean;
  timedOut: boolean;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > 0) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks);
}

function fileKindFromModeHex(modeHex: string): FileKind | undefined {
  const mode = Number.parseInt(modeHex, 16);
  if (!Number.isFinite(mode)) return undefined;
  const fileType = mode & 0xf000;
  if (fileType === 0x8000) return "file";
  if (fileType === 0x4000) return "directory";
  if (fileType === 0xa000) return "symlink";
  return undefined;
}

function parseMtimeMs(epochSecStr: string, humanTimeStr: string): number {
  const sec = Number(epochSecStr);
  const baseMs = Number.isFinite(sec) ? sec * 1000 : 0;
  const fracMatch = /\.(\d+)/.exec(humanTimeStr);
  if (!fracMatch?.[1]) return baseMs;
  const nanos = Number(fracMatch[1].slice(0, 9).padEnd(9, "0"));
  return Number.isFinite(nanos) ? baseMs + nanos / 1e6 : baseMs;
}

function parseStatFields(
  raw: string,
  fullPath: string,
): SandboxResult<FileInfo, SandboxFileErrorData> {
  const parts = raw.trim().split("|");
  const modeHex = parts[0];
  const sizeStr = parts[1];
  const secStr = parts[2];
  const humanStr = parts[3] ?? "";
  if (modeHex === undefined || sizeStr === undefined || secStr === undefined) {
    return sandboxFileErr("unknown", `Unexpected stat output: ${raw}`, fullPath);
  }
  const kind = fileKindFromModeHex(modeHex);
  if (kind === undefined) {
    return sandboxFileErr("invalid", "Unsupported file type", fullPath);
  }
  return sandboxOk({
    name: posix.basename(fullPath),
    path: fullPath,
    kind,
    size: Number(sizeStr) || 0,
    mtimeMs: parseMtimeMs(secStr, humanStr),
  });
}

function fileErrorFromStderr(
  stderr: string,
  path?: string,
  exitCode?: number | null,
): SandboxFileErrorData {
  const msg = stderr.trim();
  let code: FileErrorCode = "unknown";
  if (exitCode === 2 || /No such file or directory/i.test(msg)) {
    code = "not_found";
  } else if (exitCode === 13 || /Permission denied|Operation not permitted/i.test(msg)) {
    code = "permission_denied";
  } else if (exitCode === 20 || /Not a directory/i.test(msg)) {
    code = "not_directory";
  } else if (exitCode === 21 || /Is a directory/i.test(msg)) {
    code = "is_directory";
  } else if (
    exitCode === 22 ||
    exitCode === 40 ||
    /Invalid argument|Too many levels of symbolic links|File name too long|Directory not empty|File exists/i.test(
      msg,
    )
  ) {
    code = "invalid";
  } else if (/Not supported|Function not implemented/i.test(msg)) {
    code = "not_supported";
  }
  return {
    code,
    message: msg || `Guest operation failed (exit ${exitCode ?? "unknown"})`,
    ...(path === undefined ? {} : { path }),
  };
}

function compareUtf8Bytes(a: string, b: string): number {
  const ab = textEncoder.encode(a);
  const bb = textEncoder.encode(b);
  const len = Math.min(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    const diff = ab[i]! - bb[i]!;
    if (diff !== 0) return diff;
  }
  return ab.length - bb.length;
}

function splitNulRecords(bytes: Uint8Array): string[] {
  const records: string[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) {
      records.push(textDecoder.decode(bytes.subarray(start, i)));
      start = i + 1;
    }
  }
  return records;
}

const LIST_DIR_NAMES_SCRIPT = `
if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 2; fi
if [ ! -d "$1" ]; then exit 20; fi
cd -- "$1" || exit 13
for f in * .*; do
  [ "$f" = "." ] || [ "$f" = ".." ] && continue
  [ -e "$f" ] || [ -L "$f" ] || continue
  printf '%s\\0' "$f"
done
`;

const STAT_BATCH_SCRIPT = `
dir="$1"
shift
for f in "$@"; do
  p="$dir/$f"
  [ "$dir" = "/" ] && p="/$f"
  s=$(stat -c '%f|%s|%Y|%y' -- "$p" 2>/dev/null) || continue
  printf '%s\\0%s\\0' "$f" "$s"
done
`;

const LIST_DIR_SCRIPT = `
if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 2; fi
if [ ! -d "$1" ]; then exit 20; fi
cd -- "$1" || exit 13
for f in * .*; do
  [ "$f" = "." ] || [ "$f" = ".." ] && continue
  [ -e "$f" ] || [ -L "$f" ] || continue
  s=$(stat -c '%f|%s|%Y|%y' -- "$f" 2>/dev/null) || continue
  printf '%s\\0%s\\0' "$f" "$s"
done
`;

const WATCH_SNAPSHOT_SCRIPT = `
is_excluded() {
  _name="$1"
  _hid="$2"
  _names="$3"
  if [ "$_hid" = "1" ]; then
    case "$_name" in
      .*) return 0 ;;
    esac
  fi
  if [ -n "$_names" ]; then
    case "$_names" in
      *"/$_name/"*) return 0 ;;
    esac
  fi
  return 1
}

emit_sig() {
  _p="$1"
  _s=$(stat -c '%f|%i|%s|%y' -- "$_p" 2>/dev/null) || return 1
  if [ -L "$_p" ]; then
    _t=$(stat -L -c '%f|%i|%s|%y' -- "$_p" 2>/dev/null) || _t="dangling"
    printf '%s\\0%s|%s\\0' "$_p" "$_s" "$_t"
  else
    printf '%s\\0%s\\0' "$_p" "$_s"
  fi
}

walk_dir() {
  _d="$1"
  _rec="$2"
  _hid="$3"
  _names="$4"
  for _e in "$_d"/* "$_d"/.*; do
    _base="\${_e##*/}"
    [ "$_base" = "." ] || [ "$_base" = ".." ] && continue
    [ -e "$_e" ] || [ -L "$_e" ] || continue
    is_excluded "$_base" "$_hid" "$_names" && continue
    _child="$_d/$_base"
    [ "$_d" = "/" ] && _child="/$_base"
    emit_sig "$_child" || continue
    if [ "$_rec" = "1" ] && [ -d "$_child" ] && [ ! -L "$_child" ]; then
      walk_dir "$_child" "1" "$_hid" "$_names"
    fi
  done
}

while [ "$#" -ge 4 ]; do
  _t="$1"
  _rec="$2"
  _hid="$3"
  _names="$4"
  shift 4
  if [ ! -e "$_t" ] && [ ! -L "$_t" ]; then
    continue
  fi
  emit_sig "$_t" || continue
  if [ -d "$_t" ]; then
    walk_dir "$_t" "$_rec" "$_hid" "$_names"
  fi
done
`;

/**
 * Guest-side operations backed by an active `unkernel` `KernelInstance`.
 * Runs directly against Linux inside the Durable Object over vsock pipes.
 */
export class GuestRuntime {
  readonly #vm: KernelInstance;
  readonly #onMutate: () => void;
  readonly #user: string;
  readonly #readers = new Map<string, OpenReaderHandle>();
  readonly #activeExecs = new Map<string, ActiveExecHandle>();

  constructor(vm: KernelInstance, onMutate: () => void, user = "user") {
    this.#vm = vm;
    this.#onMutate = onMutate;
    this.#user = user;
  }

  get activeCount(): number {
    return this.#readers.size + this.#activeExecs.size;
  }

  async closeAll(): Promise<void> {
    const readerIds = [...this.#readers.keys()];
    await Promise.allSettled(readerIds.map((id) => this.readerClose(id)));
    const execIds = [...this.#activeExecs.keys()];
    await Promise.allSettled(execIds.map((id) => this.killExec(id)));
  }

  async readBinaryFile(path: string): Promise<SandboxResult<Uint8Array>> {
    const check = await this.#vm.exec(
      "sh",
      ["-c", 'if [ ! -e "$1" ]; then exit 2; fi; if [ -d "$1" ]; then exit 21; fi', "_", path],
      { user: this.#user },
    );
    if (check.exitCode !== 0) {
      return { ok: false, error: fileErrorFromStderr(check.stderr, path, check.exitCode) };
    }
    const proc = await this.#vm.spawn("cat", ["--", path], { pty: false, user: this.#user });
    void proc.stdin.close().catch(() => undefined);
    const [stdout, stderrBytes, end] = await Promise.all([
      readAllBytes(proc.stdout),
      readAllBytes(proc.stderr),
      proc.ended,
    ]);
    if (end.type !== "exit" || end.code !== 0) {
      const stderr = textDecoder.decode(stderrBytes);
      return {
        ok: false,
        error: fileErrorFromStderr(stderr, path, end.type === "exit" ? end.code : null),
      };
    }
    return sandboxOk(stdout);
  }

  async writeFile(
    path: string,
    content: Uint8Array,
    options?: { readonly append?: boolean; readonly createParents?: boolean },
  ): Promise<SandboxResult<void>> {
    const append = options?.append === true;
    const createParents = options?.createParents !== false;
    const script = createParents
      ? append
        ? 'mkdir -p -- "$(dirname -- "$1")" && cat >> "$1"'
        : 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"'
      : append
        ? 'cat >> "$1"'
        : 'cat > "$1"';

    const proc = await this.#vm.spawn("sh", ["-c", script, "_", path], {
      pty: false,
      user: this.#user,
    });

    const stdoutDrain = proc.stdout.cancel().catch(() => undefined);
    const stderrPromise = readAllBytes(proc.stderr);

    const writer = proc.stdin.getWriter();
    try {
      if (content.length > 0) {
        await writer.write(content);
      }
      await writer.close();
    } catch {
      // Guest may close early if open failed; stderr + exit status carry the error.
    } finally {
      writer.releaseLock();
    }

    const [, stderrBytes, end] = await Promise.all([stdoutDrain, stderrPromise, proc.ended]);
    if (end.type !== "exit" || end.code !== 0) {
      return {
        ok: false,
        error: fileErrorFromStderr(
          textDecoder.decode(stderrBytes),
          path,
          end.type === "exit" ? end.code : null,
        ),
      };
    }
    this.#onMutate();
    return sandboxOk(undefined);
  }

  async truncateFile(path: string, size: number): Promise<SandboxResult<void>> {
    if (!Number.isSafeInteger(size) || size < 0) {
      return sandboxFileErr("invalid", "File size must be a non-negative safe integer", path);
    }
    const res = await this.#vm.exec(
      "sh",
      [
        "-c",
        'if [ ! -e "$1" ]; then exit 2; fi; if [ -d "$1" ]; then exit 21; fi; truncate -s "$2" -- "$1"',
        "_",
        path,
        String(size),
      ],
      { user: this.#user },
    );
    if (res.exitCode !== 0) {
      return { ok: false, error: fileErrorFromStderr(res.stderr, path, res.exitCode) };
    }
    this.#onMutate();
    return sandboxOk(undefined);
  }

  async flushFile(path: string): Promise<SandboxResult<void>> {
    const res = await this.#vm.exec(
      "sh",
      [
        "-c",
        'if [ ! -e "$1" ]; then exit 2; fi; if [ -d "$1" ]; then exit 21; fi; fsync -- "$1"',
        "_",
        path,
      ],
      { user: this.#user },
    );
    if (res.exitCode !== 0) {
      return { ok: false, error: fileErrorFromStderr(res.stderr, path, res.exitCode) };
    }
    await this.#vm.sync();
    return sandboxOk(undefined);
  }

  async flushDir(path: string): Promise<SandboxResult<void>> {
    const res = await this.#vm.exec(
      "sh",
      [
        "-c",
        'if [ ! -e "$1" ]; then exit 2; fi; if [ ! -d "$1" ]; then exit 20; fi; fsync -- "$1"',
        "_",
        path,
      ],
      { user: this.#user },
    );
    if (res.exitCode !== 0) {
      return { ok: false, error: fileErrorFromStderr(res.stderr, path, res.exitCode) };
    }
    await this.#vm.sync();
    return sandboxOk(undefined);
  }

  async renameFile(sourcePath: string, destinationPath: string): Promise<SandboxResult<void>> {
    const res = await this.#vm.exec(
      "sh",
      [
        "-c",
        'if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 2; fi; mv -f -- "$1" "$2"',
        "_",
        sourcePath,
        destinationPath,
      ],
      { user: this.#user },
    );
    if (res.exitCode !== 0) {
      return { ok: false, error: fileErrorFromStderr(res.stderr, sourcePath, res.exitCode) };
    }
    this.#onMutate();
    return sandboxOk(undefined);
  }

  async fileInfo(path: string): Promise<SandboxResult<FileInfo>> {
    const res = await this.#vm.exec("stat", ["-c", "%f|%s|%Y|%y", "--", path], {
      user: this.#user,
    });
    if (res.exitCode !== 0) {
      return { ok: false, error: fileErrorFromStderr(res.stderr, path, res.exitCode) };
    }
    return parseStatFields(res.stdout, path);
  }

  async listDir(path: string): Promise<SandboxResult<FileInfo[]>> {
    const res = await this.#vm.exec("sh", ["-c", LIST_DIR_SCRIPT, "_", path], {
      encoding: "buffer",
      user: this.#user,
    });
    if (res.exitCode !== 0) {
      return {
        ok: false,
        error: fileErrorFromStderr(textDecoder.decode(res.stderr), path, res.exitCode),
      };
    }
    const records = splitNulRecords(res.stdout);
    const items: Array<{ name: string; stat: string }> = [];
    for (let i = 0; i + 1 < records.length; i += 2) {
      items.push({ name: records[i]!, stat: records[i + 1]! });
    }
    items.sort((a, b) => compareUtf8Bytes(a.name, b.name));

    const infos: FileInfo[] = [];
    for (const item of items) {
      const entryPath = posix.resolve(path, item.name);
      const parsed = parseStatFields(item.stat, entryPath);
      if (parsed.ok) infos.push(parsed.value);
    }
    return sandboxOk(infos);
  }

  async listDirNames(path: string): Promise<SandboxResult<string[]>> {
    const res = await this.#vm.exec("sh", ["-c", LIST_DIR_NAMES_SCRIPT, "_", path], {
      encoding: "buffer",
      user: this.#user,
    });
    if (res.exitCode !== 0) {
      return {
        ok: false,
        error: fileErrorFromStderr(textDecoder.decode(res.stderr), path, res.exitCode),
      };
    }
    const names = splitNulRecords(res.stdout);
    names.sort(compareUtf8Bytes);
    return sandboxOk(names);
  }

  async statBatch(dirPath: string, names: readonly string[]): Promise<SandboxResult<FileInfo[]>> {
    if (names.length === 0) return sandboxOk([]);
    const res = await this.#vm.exec("sh", ["-c", STAT_BATCH_SCRIPT, "_", dirPath, ...names], {
      encoding: "buffer",
      user: this.#user,
    });
    if (res.exitCode !== 0) {
      return {
        ok: false,
        error: fileErrorFromStderr(textDecoder.decode(res.stderr), dirPath, res.exitCode),
      };
    }
    const records = splitNulRecords(res.stdout);
    const infos: FileInfo[] = [];
    for (let i = 0; i + 1 < records.length; i += 2) {
      const name = records[i]!;
      const stat = records[i + 1]!;
      const parsed = parseStatFields(stat, posix.resolve(dirPath, name));
      if (parsed.ok) infos.push(parsed.value);
    }
    return sandboxOk(infos);
  }

  async canonicalPath(path: string): Promise<SandboxResult<string>> {
    const res = await this.#vm.exec(
      "sh",
      ["-c", 'if [ ! -e "$1" ]; then exit 2; fi; realpath "$1"', "_", path],
      { user: this.#user },
    );
    if (res.exitCode !== 0) {
      return { ok: false, error: fileErrorFromStderr(res.stderr, path, res.exitCode) };
    }
    return sandboxOk(res.stdout.replace(/\n$/, ""));
  }

  async createDir(path: string, recursive: boolean): Promise<SandboxResult<void>> {
    const args = recursive ? ["-p", "--", path] : ["--", path];
    const res = await this.#vm.exec("mkdir", args, { user: this.#user });
    if (res.exitCode !== 0) {
      return { ok: false, error: fileErrorFromStderr(res.stderr, path, res.exitCode) };
    }
    this.#onMutate();
    return sandboxOk(undefined);
  }

  async remove(path: string, recursive: boolean, force: boolean): Promise<SandboxResult<void>> {
    let script: string;
    if (recursive && force) {
      script = 'rm -rf -- "$1"';
    } else if (recursive) {
      script = 'if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 2; fi; rm -rf -- "$1"';
    } else if (force) {
      script =
        'if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 0; fi; if [ -d "$1" ] && [ ! -L "$1" ]; then exit 21; fi; rm -f -- "$1"';
    } else {
      script =
        'if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 2; fi; if [ -d "$1" ] && [ ! -L "$1" ]; then exit 21; fi; rm -- "$1"';
    }
    const res = await this.#vm.exec("sh", ["-c", script, "_", path], { user: this.#user });
    if (res.exitCode !== 0) {
      return { ok: false, error: fileErrorFromStderr(res.stderr, path, res.exitCode) };
    }
    this.#onMutate();
    return sandboxOk(undefined);
  }

  async createTempDir(prefix?: string): Promise<SandboxResult<string>> {
    const safePrefix = (prefix ?? "tmp-").replace(/\//g, "_");
    const res = await this.#vm.exec("mktemp", ["-d", `/tmp/${safePrefix}XXXXXX`], {
      user: this.#user,
    });
    if (res.exitCode !== 0) {
      return { ok: false, error: fileErrorFromStderr(res.stderr, undefined, res.exitCode) };
    }
    return sandboxOk(res.stdout.trim());
  }

  async createTempFile(prefix?: string, suffix?: string): Promise<SandboxResult<string>> {
    const dir = await this.createTempDir("tmp-");
    if (!dir.ok) return dir;
    const filePath = posix.join(dir.value, `${prefix ?? ""}${crypto.randomUUID()}${suffix ?? ""}`);
    const written = await this.writeFile(filePath, new Uint8Array(0), {
      append: false,
      createParents: false,
    });
    if (!written.ok) return written;
    return sandboxOk(filePath);
  }

  async openBinaryReader(
    path: string,
    noFollow: boolean,
  ): Promise<SandboxResult<SandboxOpenReaderResult>> {
    const validate = await this.#vm.exec(
      "sh",
      [
        "-c",
        'if [ "$2" = "1" ] && [ -L "$1" ]; then exit 40; fi; if [ ! -e "$1" ]; then exit 2; fi; if [ -d "$1" ]; then exit 21; fi; if [ ! -f "$1" ]; then exit 22; fi',
        "_",
        path,
        noFollow ? "1" : "0",
      ],
      { user: this.#user },
    );
    if (validate.exitCode !== 0) {
      if (validate.exitCode === 40) {
        return sandboxFileErr("invalid", "Symbolic links are not allowed", path);
      }
      if (validate.exitCode === 21) {
        return sandboxFileErr(
          "is_directory",
          "EISDIR: illegal operation on a directory, read",
          path,
        );
      }
      if (validate.exitCode === 22) {
        return sandboxFileErr("invalid", "Not a regular file", path);
      }
      return { ok: false, error: fileErrorFromStderr(validate.stderr, path, validate.exitCode) };
    }

    // Hold fd 3 open in a lightweight idle shell so /proc/$pid/fd/3 stays pinned to this inode even after renames.
    const proc = await this.#vm.spawn(
      "sh",
      ["-c", 'exec 3< "$1" || exit 1; printf "%s\\n" "$$"; read _', "_", path],
      { pty: false, user: this.#user },
    );

    const stderrPromise = readAllBytes(proc.stderr);
    const stdoutReader = proc.stdout.getReader();
    let pidLine = "";
    try {
      while (!pidLine.includes("\n")) {
        const { done, value } = await stdoutReader.read();
        if (done) break;
        pidLine += textDecoder.decode(value, { stream: true });
      }
    } finally {
      stdoutReader.releaseLock();
    }

    const pid = Number.parseInt(pidLine.trim(), 10);
    if (!Number.isFinite(pid) || pid <= 0) {
      await proc.close().catch(() => undefined);
      const stderrBytes = await stderrPromise.catch(() => new Uint8Array(0));
      return {
        ok: false,
        error: fileErrorFromStderr(textDecoder.decode(stderrBytes), path, 1),
      };
    }

    void proc.stdout.cancel().catch(() => undefined);
    void stderrPromise.catch(() => undefined);

    const readerId = crypto.randomUUID();
    const stdinWriter = proc.stdin.getWriter();
    const handle: OpenReaderHandle = {
      proc,
      stdinWriter,
      fdPath: `/proc/${pid}/fd/3`,
      path,
      closed: false,
    };
    this.#readers.set(readerId, handle);
    void proc.ended.finally(() => {
      if (this.#readers.get(readerId) === handle) {
        this.#readers.delete(readerId);
      }
    });
    return sandboxOk({ readerId, path });
  }

  async readerInfo(readerId: string): Promise<SandboxResult<FileInfo>> {
    const handle = this.#readers.get(readerId);
    if (!handle || handle.closed) {
      return sandboxFileErr("invalid", "Binary reader is closed");
    }
    const res = await this.#vm.exec("stat", ["-L", "-c", "%f|%s|%Y|%y", "--", handle.fdPath], {
      user: this.#user,
    });
    if (res.exitCode !== 0) {
      return { ok: false, error: fileErrorFromStderr(res.stderr, handle.path, res.exitCode) };
    }
    return parseStatFields(res.stdout, handle.path);
  }

  async readerRead(
    readerId: string,
    offset: number,
    length: number,
  ): Promise<SandboxResult<Uint8Array>> {
    const handle = this.#readers.get(readerId);
    if (!handle || handle.closed) {
      return sandboxFileErr("invalid", "Binary reader is closed");
    }
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0
    ) {
      return sandboxFileErr(
        "invalid",
        "Offset and length must be non-negative safe integers",
        handle.path,
      );
    }
    if (length === 0) return sandboxOk(new Uint8Array(0));

    const proc = await this.#vm.spawn(
      "sh",
      [
        "-c",
        'tail -c "+$2" -- "$1" | head -c "$3"',
        "_",
        handle.fdPath,
        String(offset + 1),
        String(length),
      ],
      { pty: false, user: this.#user },
    );
    void proc.stdin.close().catch(() => undefined);
    const [stdout, stderrBytes, end] = await Promise.all([
      readAllBytes(proc.stdout),
      readAllBytes(proc.stderr),
      proc.ended,
    ]);
    if (end.type !== "exit" || end.code !== 0) {
      return {
        ok: false,
        error: fileErrorFromStderr(
          textDecoder.decode(stderrBytes),
          handle.path,
          end.type === "exit" ? end.code : null,
        ),
      };
    }
    return sandboxOk(stdout);
  }

  async readerScanLines(
    readerId: string,
    startLine: number,
    endLine?: number,
  ): Promise<SandboxResult<LineScan>> {
    const handle = this.#readers.get(readerId);
    if (!handle || handle.closed) {
      return sandboxFileErr("invalid", "Binary reader is closed");
    }
    if (
      !Number.isSafeInteger(startLine) ||
      startLine < 0 ||
      (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine <= startLine))
    ) {
      return sandboxFileErr("invalid", "Invalid line range", handle.path);
    }

    const scanner = new LineScanner(startLine, endLine);
    const proc = await this.#vm.spawn("cat", ["--", handle.fdPath], {
      pty: false,
      user: this.#user,
    });
    void proc.stdin.close().catch(() => undefined);
    const stderrPromise = readAllBytes(proc.stderr);

    const reader = proc.stdout.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.length > 0) scanner.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const [stderrBytes, end] = await Promise.all([stderrPromise, proc.ended]);
    if (end.type !== "exit" || end.code !== 0) {
      return {
        ok: false,
        error: fileErrorFromStderr(
          textDecoder.decode(stderrBytes),
          handle.path,
          end.type === "exit" ? end.code : null,
        ),
      };
    }
    return sandboxOk(scanner.finish());
  }

  async readerClose(readerId: string): Promise<void> {
    const handle = this.#readers.get(readerId);
    if (!handle) return;
    handle.closed = true;
    this.#readers.delete(readerId);
    try {
      await handle.stdinWriter.close();
    } catch {
      // Ignore already-closed stdin.
    }
    try {
      handle.stdinWriter.releaseLock();
    } catch {
      // Ignore.
    }
    await handle.proc.close().catch(() => undefined);
  }

  async watchSnapshot(
    targets: readonly WatchTarget[],
  ): Promise<SandboxResult<SandboxWatchSnapshot>> {
    const args: string[] = ["-c", WATCH_SNAPSHOT_SCRIPT, "_"];
    for (const target of targets) {
      const excludedNames =
        target.exclude?.names && target.exclude.names.length > 0
          ? `/${target.exclude.names.join("/")}/`
          : "";
      args.push(
        target.path,
        target.recursive === true ? "1" : "0",
        target.exclude?.hidden === true ? "1" : "0",
        excludedNames,
      );
    }
    const res = await this.#vm.exec("sh", args, { encoding: "buffer", user: this.#user });
    if (res.exitCode !== 0) {
      return {
        ok: false,
        error: fileErrorFromStderr(textDecoder.decode(res.stderr), undefined, res.exitCode),
      };
    }
    const records = splitNulRecords(res.stdout);
    const snapshot: SandboxWatchSnapshot = {};
    for (let i = 0; i + 1 < records.length; i += 2) {
      snapshot[records[i]!] = records[i + 1]!;
    }
    return sandboxOk(snapshot);
  }

  async exec(
    request: SandboxExecRequest,
    onOutput?: SandboxOutputCallback,
  ): Promise<SandboxResult<SandboxExecResult, SandboxExecutionErrorData>> {
    let file: string;
    let args: string[];
    let env: Record<string, string> | undefined = request.env;

    if (typeof request.command === "string") {
      file = "/bin/sh";
      args = ["-c", request.command];
    } else {
      if (request.command.length === 0) {
        return sandboxExecErr("spawn_error", "Empty command");
      }
      file = request.command[0]!;
      args = request.command.slice(1);
    }

    if (request.inheritEnv === false) {
      const envPairs = Object.entries(request.env ?? {}).map(([k, v]) => `${k}=${v}`);
      args = ["-i", ...envPairs, file, ...args];
      file = "/usr/bin/env";
      env = undefined;
    }

    let proc: Subprocess;
    try {
      proc = await this.#vm.spawn(file, args, {
        pty: false,
        cwd: request.cwd,
        ...(env === undefined ? {} : { env }),
        user: this.#user,
      });
    } catch (error) {
      if (error instanceof PtyError && error.code === "EREMOTE") {
        if (error.stage === "exec" || error.stage === "chdir" || error.stage === "user") {
          return sandboxExecErr("spawn_error", error.message);
        }
      }
      return sandboxExecErr("spawn_error", error instanceof Error ? error.message : String(error));
    }

    const handle: ActiveExecHandle = { proc, killed: false, timedOut: false };
    this.#activeExecs.set(request.execId, handle);
    void proc.stdin.close().catch(() => undefined);

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    if (request.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        handle.timedOut = true;
        void this.#killHandle(handle);
      }, request.timeoutMs);
    }

    // Spill state: keep prefix in memory until threshold is exceeded, then spill to /tmp.
    const spill = request.spill;
    let seenBytes = 0;
    let seenNewlines = 0;
    const spillPrefix: Uint8Array[] = [];
    let spillPath: string | undefined;
    let spillStarted = false;
    let spillChain: Promise<void> = Promise.resolve();
    let spillError: Error | undefined;

    const recordSpillChunk = (chunk: Uint8Array) => {
      if (spill === undefined || chunk.length === 0 || spillError !== undefined) return;
      if (spillStarted) {
        const copy = chunk.slice();
        spillChain = spillChain.then(async () => {
          if (spillPath === undefined || spillError !== undefined) return;
          const res = await this.writeFile(spillPath, copy, { append: true, createParents: false });
          if (!res.ok) spillError = new Error(res.error.message);
        });
        return;
      }
      seenBytes += chunk.length;
      for (let i = chunk.indexOf(0x0a); i !== -1; i = chunk.indexOf(0x0a, i + 1)) {
        seenNewlines++;
      }
      const lines = seenNewlines + (chunk[chunk.length - 1] === 0x0a ? 0 : 1);
      spillPrefix.push(chunk.slice());
      if (seenBytes <= spill.afterBytes && lines <= spill.afterLines) {
        return;
      }
      spillStarted = true;
      const initialBytes = concatBytes(spillPrefix);
      spillPrefix.length = 0;
      spillChain = spillChain.then(async () => {
        const created = await this.createTempFile("pi-spill-", ".log");
        if (!created.ok) {
          spillError = new Error(created.error.message);
          return;
        }
        spillPath = created.value;
        const written = await this.writeFile(spillPath, initialBytes, {
          append: false,
          createParents: false,
        });
        if (!written.ok) spillError = new Error(written.error.message);
      });
    };

    let callbackError: Error | undefined;
    let outputChain: Promise<void> = Promise.resolve();

    const pump = async (stream: "stdout" | "stderr", readable: ReadableStream<Uint8Array>) => {
      const reader = readable.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.length === 0) continue;
          recordSpillChunk(value);
          if (onOutput !== undefined && callbackError === undefined) {
            const copy = value.slice();
            outputChain = outputChain.then(async () => {
              if (callbackError !== undefined) return;
              try {
                await onOutput(stream, copy);
              } catch (error) {
                callbackError = error instanceof Error ? error : new Error(String(error));
                void this.#killHandle(handle);
              }
            });
          }
        }
      } catch {
        // Stream aborted when process is killed/closed.
      } finally {
        reader.releaseLock();
      }
    };

    try {
      const [, , end] = await Promise.all([
        pump("stdout", proc.stdout),
        pump("stderr", proc.stderr),
        proc.ended.catch(() => ({ type: "closed" as const })),
      ]);
      await outputChain;
      await spillChain;

      if (callbackError !== undefined) {
        return sandboxExecErr("callback_error", callbackError.message, spillPath);
      }
      if (handle.timedOut) {
        return sandboxExecErr("timeout", "Command timed out", spillPath);
      }
      if (handle.killed) {
        return sandboxExecErr("aborted", "aborted", spillPath);
      }
      if (spillError !== undefined) {
        return sandboxExecErr("unknown", spillError.message, spillPath);
      }

      const exitCode =
        end.type === "exit" ? end.code : end.type === "signal" ? 128 + end.signal : 1;
      this.#onMutate();
      return sandboxOk({
        exitCode,
        ...(spillPath === undefined ? {} : { spillPath }),
      });
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      this.#activeExecs.delete(request.execId);
    }
  }

  async killExec(execId: string): Promise<void> {
    const handle = this.#activeExecs.get(execId);
    if (!handle) return;
    handle.killed = true;
    await this.#killHandle(handle);
  }

  async #killHandle(handle: ActiveExecHandle): Promise<void> {
    try {
      // Kill the process group so child processes (e.g. `sh -c "sleep 10"`) exit immediately.
      await this.#vm
        .exec("kill", ["-9", `-${handle.proc.pid}`], { user: this.#user })
        .catch(() => undefined);
    } catch {
      // Ignore if already exited.
    }
    try {
      handle.proc.kill("SIGKILL");
    } catch {
      // Ignore.
    }
    await handle.proc.close().catch(() => undefined);
  }
}
