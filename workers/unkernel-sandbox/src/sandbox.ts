import type { FileInfo, LineScan, WatchTarget } from "@earendil-works/pi-durable/env";
import { DurableObject } from "cloudflare:workers";
import unkernelWasm from "unkernel/unkernel.wasm";
import { createKernel, type KernelInstance } from "unkernel/web";

import { clearPersistentDataDisk, openPersistentDataDisk } from "./disk.ts";
import { GuestRuntime } from "./guest.ts";
import type {
  SandboxExecRequest,
  SandboxExecResult,
  SandboxExecutionErrorData,
  SandboxInfo,
  SandboxOpenReaderResult,
  SandboxOutputCallback,
  SandboxResult,
  SandboxWatchSnapshot,
  UnkernelSandboxRpc,
} from "./protocol.ts";

export const DEFAULT_SANDBOX_MEMORY_MIB = 64;
export const DEFAULT_SANDBOX_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_SANDBOX_CWD = "/data";

const SYNC_DEBOUNCE_MS = 100;

let waitAsyncDisabled = false;

/**
 * unkernel's WASI `poll_oneoff` uses `Atomics.waitAsync` for 1-4ms sleeps when available.
 * In Cloudflare's workerd, `Atomics.waitAsync` settles outside the isolate's IoContext and
 * crashes the runtime when resuming a JSPI stack. Disabling it forces standard `setTimeout`.
 */
function disableWorkerdWaitAsync(): void {
  if (waitAsyncDisabled) return;
  waitAsyncDisabled = true;
  if (typeof Atomics.waitAsync === "function") {
    try {
      Object.defineProperty(Atomics, "waitAsync", {
        value: undefined,
        configurable: true,
        writable: true,
      });
    } catch {
      // Ignore if frozen.
    }
  }
}

/**
 * Durable Object hosting a Linux 7.x VM via `unkernel` with persistent ext4 storage in DO KV.
 *
 * Deploy as its own Worker and wrap a stub on the caller side with `UnkernelExecutionEnv`
 * to expose a full `@earendil-works/pi-durable/env` `ExecutionEnv`.
 */
export class UnkernelSandboxDurableObject<TEnv = Env>
  extends DurableObject<TEnv>
  implements UnkernelSandboxRpc
{
  /** Guest memory in MiB. Keep well below Cloudflare's 128 MiB isolate limit. */
  protected memoryMiB = DEFAULT_SANDBOX_MEMORY_MIB;
  /** Sync and stop the idle VM after this many milliseconds (0 disables auto-stop). */
  protected idleTimeoutMs = DEFAULT_SANDBOX_IDLE_TIMEOUT_MS;
  /** Optional HTTP(S) URL of a read-only distro image (e.g. alpine.erofs) served with Range requests. */
  protected distroUrl: string | undefined = undefined;
  /** Default working directory inside the guest (mounted on persistent `/data` ext4 disk). */
  protected defaultCwd = DEFAULT_SANDBOX_CWD;

  #vm: KernelInstance | undefined;
  #guest: GuestRuntime | undefined;
  #booting: Promise<GuestRuntime> | undefined;
  #inFlight = 0;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #syncPending = false;
  #syncRunning: Promise<void> | undefined;

  async #ensureRuntime(): Promise<GuestRuntime> {
    if (this.#guest !== undefined && this.#vm !== undefined && !this.#vm.kernel.result) {
      return this.#guest;
    }
    if (this.#booting === undefined) {
      this.#booting = (async () => {
        disableWorkerdWaitAsync();
        const dataDisk = await openPersistentDataDisk(this.ctx.storage, unkernelWasm);
        const vm = await createKernel({
          kernel: unkernelWasm,
          memoryMiB: this.memoryMiB,
          jit: false,
          disks: [dataDisk],
          ...(this.distroUrl === undefined ? {} : { distro: this.distroUrl }),
          log: (msg) => console.log(`[unkernel] ${msg}`),
        });
        const guest = new GuestRuntime(vm, () => this.#scheduleSync());
        this.#vm = vm;
        this.#guest = guest;
        void vm.exited.then(() => {
          if (this.#vm === vm) {
            this.#vm = undefined;
            this.#guest = undefined;
          }
        });
        return guest;
      })().finally(() => {
        this.#booting = undefined;
      });
    }
    return this.#booting;
  }

  async #withRuntime<T>(fn: (guest: GuestRuntime) => Promise<T>): Promise<T> {
    this.#clearIdleTimer();
    this.#inFlight++;
    try {
      const guest = await this.#ensureRuntime();
      return await fn(guest);
    } finally {
      this.#inFlight--;
      this.#armIdleTimer();
    }
  }

  #scheduleSync(): void {
    this.#syncPending = true;
    if (this.#syncRunning !== undefined) return;
    const task = (async () => {
      while (this.#syncPending) {
        this.#syncPending = false;
        await new Promise((resolve) => setTimeout(resolve, SYNC_DEBOUNCE_MS));
        const vm = this.#vm;
        if (!vm || vm.kernel.result) break;
        await vm.sync({ timeout: 5_000 }).catch(() => false);
      }
    })().finally(() => {
      this.#syncRunning = undefined;
    });
    this.#syncRunning = task;
    this.ctx.waitUntil(task);
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #armIdleTimer(): void {
    if (this.idleTimeoutMs <= 0) return;
    if (this.#inFlight > 0) return;
    if ((this.#guest?.activeCount ?? 0) > 0) return;
    this.#clearIdleTimer();
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      if (this.#inFlight > 0 || (this.#guest?.activeCount ?? 0) > 0) return;
      this.ctx.waitUntil(this.stop());
    }, this.idleTimeoutMs);
  }

  async info(): Promise<SandboxInfo> {
    return {
      os: "linux",
      arch: "arm64",
      home: "/root",
      tmpdir: "/tmp",
      cwd: this.defaultCwd,
      memoryMiB: this.memoryMiB,
    };
  }

  async sync(): Promise<boolean> {
    const vm = this.#vm;
    if (!vm || vm.kernel.result) return true;
    return vm.sync({ timeout: 5_000 });
  }

  async stop(): Promise<void> {
    this.#clearIdleTimer();
    const vm = this.#vm;
    const guest = this.#guest;
    if (!vm) return;
    try {
      await guest?.closeAll();
      if (!vm.kernel.result) {
        await vm.sync({ timeout: 5_000 }).catch(() => false);
        vm.stop({ reason: "stopped by host" });
        await vm.exited.catch(() => undefined);
      }
    } finally {
      if (this.#vm === vm) {
        this.#vm = undefined;
        this.#guest = undefined;
      }
    }
  }

  async reset(): Promise<void> {
    await this.stop();
    clearPersistentDataDisk(this.ctx.storage);
  }

  readBinaryFile(path: string): Promise<SandboxResult<Uint8Array>> {
    return this.#withRuntime((guest) => guest.readBinaryFile(path));
  }

  writeFile(
    path: string,
    content: Uint8Array,
    options?: { readonly append?: boolean; readonly createParents?: boolean },
  ): Promise<SandboxResult<void>> {
    return this.#withRuntime((guest) => guest.writeFile(path, content, options));
  }

  truncateFile(path: string, size: number): Promise<SandboxResult<void>> {
    return this.#withRuntime((guest) => guest.truncateFile(path, size));
  }

  flushFile(path: string): Promise<SandboxResult<void>> {
    return this.#withRuntime((guest) => guest.flushFile(path));
  }

  flushDir(path: string): Promise<SandboxResult<void>> {
    return this.#withRuntime((guest) => guest.flushDir(path));
  }

  renameFile(sourcePath: string, destinationPath: string): Promise<SandboxResult<void>> {
    return this.#withRuntime((guest) => guest.renameFile(sourcePath, destinationPath));
  }

  fileInfo(path: string): Promise<SandboxResult<FileInfo>> {
    return this.#withRuntime((guest) => guest.fileInfo(path));
  }

  listDir(path: string): Promise<SandboxResult<FileInfo[]>> {
    return this.#withRuntime((guest) => guest.listDir(path));
  }

  listDirNames(path: string): Promise<SandboxResult<string[]>> {
    return this.#withRuntime((guest) => guest.listDirNames(path));
  }

  statBatch(dirPath: string, names: readonly string[]): Promise<SandboxResult<FileInfo[]>> {
    return this.#withRuntime((guest) => guest.statBatch(dirPath, names));
  }

  canonicalPath(path: string): Promise<SandboxResult<string>> {
    return this.#withRuntime((guest) => guest.canonicalPath(path));
  }

  createDir(path: string, recursive: boolean): Promise<SandboxResult<void>> {
    return this.#withRuntime((guest) => guest.createDir(path, recursive));
  }

  remove(path: string, recursive: boolean, force: boolean): Promise<SandboxResult<void>> {
    return this.#withRuntime((guest) => guest.remove(path, recursive, force));
  }

  createTempDir(prefix?: string): Promise<SandboxResult<string>> {
    return this.#withRuntime((guest) => guest.createTempDir(prefix));
  }

  createTempFile(prefix?: string, suffix?: string): Promise<SandboxResult<string>> {
    return this.#withRuntime((guest) => guest.createTempFile(prefix, suffix));
  }

  openBinaryReader(
    path: string,
    noFollow: boolean,
  ): Promise<SandboxResult<SandboxOpenReaderResult>> {
    return this.#withRuntime((guest) => guest.openBinaryReader(path, noFollow));
  }

  readerInfo(readerId: string): Promise<SandboxResult<FileInfo>> {
    return this.#withRuntime((guest) => guest.readerInfo(readerId));
  }

  readerRead(readerId: string, offset: number, length: number): Promise<SandboxResult<Uint8Array>> {
    return this.#withRuntime((guest) => guest.readerRead(readerId, offset, length));
  }

  readerScanLines(
    readerId: string,
    startLine: number,
    endLine?: number,
  ): Promise<SandboxResult<LineScan>> {
    return this.#withRuntime((guest) => guest.readerScanLines(readerId, startLine, endLine));
  }

  async readerClose(readerId: string): Promise<void> {
    if (!this.#guest) return;
    await this.#guest.readerClose(readerId);
    this.#armIdleTimer();
  }

  watchSnapshot(targets: readonly WatchTarget[]): Promise<SandboxResult<SandboxWatchSnapshot>> {
    return this.#withRuntime((guest) => guest.watchSnapshot(targets));
  }

  exec(
    request: SandboxExecRequest,
    onOutput?: SandboxOutputCallback,
  ): Promise<SandboxResult<SandboxExecResult, SandboxExecutionErrorData>> {
    return this.#withRuntime((guest) => guest.exec(request, onOutput));
  }

  async killExec(execId: string): Promise<void> {
    if (!this.#guest) return;
    await this.#guest.killExec(execId);
  }
}
