import type { FileInfo, LineScan, WatchTarget } from "@earendil-works/pi-durable/env";
import { DurableObject } from "cloudflare:workers";
import { migrate } from "reylo";
import unkernelWasm from "unkernel/unkernel.wasm";
import { createKernel, NetStack, type KernelInstance } from "unkernel/web";

import {
  clearPersistentDataDisk,
  hasPersistentDataDiskData,
  openPersistentDataDisk,
} from "./disk.ts";
import { DEFAULT_DISTRO_ASSET_PATH, loadDistroFromAssets } from "./distro.ts";
import { GuestRuntime } from "./guest.ts";
import { createCloudflareNetBackend } from "./net.ts";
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
export const DEFAULT_SANDBOX_USER = "user";
export const DEFAULT_SANDBOX_HOME = "/home/user";
export const DEFAULT_SANDBOX_CWD = "/home/user/workspace";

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

export interface UnkernelSandboxEnv {
  readonly ASSETS: Fetcher;
}

/**
 * Durable Object hosting an Alpine Linux VM via `unkernel` with persistent ext4 storage in DO SQLite
 * and native outbound TCP/DNS networking.
 *
 * Deploy as its own Worker and wrap a stub on the caller side with `UnkernelExecutionEnv`
 * to expose a full `@earendil-works/pi-durable/env` `ExecutionEnv`.
 */
export class UnkernelSandboxDurableObject<TEnv extends UnkernelSandboxEnv = Env>
  extends DurableObject<TEnv>
  implements UnkernelSandboxRpc
{
  constructor(ctx: DurableObjectState, env: TEnv) {
    super(ctx, env);
    migrate(this.ctx.storage);
  }

  /** Guest memory in MiB. Keep well below Cloudflare's 128 MiB isolate limit. */
  protected memoryMiB = DEFAULT_SANDBOX_MEMORY_MIB;
  /** Sync and stop the idle VM after this many milliseconds (0 disables auto-stop). */
  protected idleTimeoutMs = DEFAULT_SANDBOX_IDLE_TIMEOUT_MS;
  /** Path of the read-only distro image inside static `ASSETS`. */
  protected distroAssetPath = DEFAULT_DISTRO_ASSET_PATH;
  /** Guest user account used for file operations and command execution. */
  protected guestUser = DEFAULT_SANDBOX_USER;
  /** Home directory inside the guest. */
  protected defaultHome = DEFAULT_SANDBOX_HOME;
  /** Default working directory inside the guest (persisted on the Alpine overlay). */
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
        const [distroDisk, dataDisk] = await Promise.all([
          loadDistroFromAssets(this.env.ASSETS, this.distroAssetPath),
          openPersistentDataDisk(this.ctx.storage, unkernelWasm),
        ]);
        const netBackend = createCloudflareNetBackend();
        const net = new NetStack({
          backend: netBackend,
          log: (msg) => console.log(`[unkernel:net] ${msg}`),
        });
        let vm: KernelInstance;
        try {
          vm = await createKernel({
            kernel: unkernelWasm,
            memoryMiB: this.memoryMiB,
            jit: false,
            distro: distroDisk,
            disks: [dataDisk],
            net,
            log: (msg) => console.log(`[unkernel] ${msg}`),
          });
        } catch (error) {
          netBackend.close?.();
          throw error;
        }
        const ensureCwd = await vm.exec("mkdir", ["-p", "--", this.defaultCwd], {
          user: this.guestUser,
        });
        if (ensureCwd.exitCode !== 0) {
          vm.stop({ reason: "failed to prepare workspace directory" });
          await vm.exited.catch(() => undefined);
          netBackend.close?.();
          throw new Error(
            `Failed to create workspace directory "${this.defaultCwd}": ${ensureCwd.stderr.trim() || `exit ${ensureCwd.exitCode}`}`,
          );
        }
        const guest = new GuestRuntime(vm, () => this.#scheduleSync(), this.guestUser);
        this.#vm = vm;
        this.#guest = guest;
        void vm.exited.then(() => {
          netBackend.close?.();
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
      home: this.defaultHome,
      tmpdir: "/tmp",
      cwd: this.defaultCwd,
      memoryMiB: this.memoryMiB,
    };
  }

  async hasUserData(): Promise<boolean> {
    if (this.#vm !== undefined && !this.#vm.kernel.result) {
      return true;
    }
    return hasPersistentDataDiskData(this.ctx.storage);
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

  async destroy(): Promise<void> {
    await this.stop();
    await this.ctx.storage.deleteAll();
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
