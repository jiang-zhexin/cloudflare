import { DurableObject } from "cloudflare:workers";
import { migrate } from "reylo";
import unkernelWasm from "unkernel/unkernel.wasm";
import {
  BaseDisk,
  createKernel,
  NetStack,
  type KernelInstance,
  type Subprocess,
} from "unkernel/web";

import { clearPersistentDataDisk, openPersistentDataDisk } from "./disk.ts";
import { createCloudflareNetBackend } from "./net.ts";

// Leave room for the host and disk cache within the isolate's 128 MiB limit.
const DEFAULT_SANDBOX_MEMORY_MIB = 64;
const DEFAULT_SANDBOX_USER = "user";
const DEFAULT_SANDBOX_HOME = "/home/user";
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

async function loadAsset(assets: Fetcher, name: string): Promise<Uint8Array> {
  const response = await assets.fetch(`http://localhost/${name}`);
  if (!response.ok) throw new Error(`Failed to load ${name} (HTTP ${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

export class UnkernelSandbox extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(this.ctx.storage);
  }

  #vm: KernelInstance | undefined;
  #booting: Promise<KernelInstance> | undefined;
  #stopping: Promise<void> | undefined;
  #opening = 0;
  readonly #sessions = new Set<Subprocess>();
  #syncRunning: Promise<unknown> | undefined;

  async #boot(): Promise<KernelInstance> {
    disableWorkerdWaitAsync();
    const [initrd, alpine, dataDisk] = await Promise.all([
      loadAsset(this.env.ASSETS, "initrd.cpio"),
      loadAsset(this.env.ASSETS, "alpine.erofs"),
      openPersistentDataDisk(this.ctx.storage, unkernelWasm, () => this.#scheduleSync()),
    ]);
    const backend = createCloudflareNetBackend();
    let vm: KernelInstance;
    try {
      vm = await createKernel({
        kernel: unkernelWasm,
        initrd,
        distro: new BaseDisk({
          size: alpine.byteLength,
          read: (offset, length) => alpine.subarray(offset, offset + length),
        }),
        memoryMiB: DEFAULT_SANDBOX_MEMORY_MIB,
        jit: false,
        disks: [dataDisk],
        net: new NetStack({ backend, log: (msg) => console.log(`[unkernel:net] ${msg}`) }),
        log: (msg) => console.log(`[unkernel] ${msg}`),
      });
    } catch (error) {
      backend.close?.();
      throw error;
    }
    void vm.exited.then(() => {
      backend.close?.();
      if (this.#vm === vm) this.#vm = undefined;
    });
    try {
      this.#vm = vm;
      return vm;
    } catch (error) {
      vm.stop({ reason: "failed to prepare guest" });
      await vm.exited;
      throw error;
    }
  }

  // Only reachable through the project's Durable Object binding. The token is
  // pi-env's stdio synchronization marker, not a public authentication token.
  async openChannel(token: string, stdin: ReadableStream<Uint8Array>) {
    if (!/^[a-f0-9]{32}$/.test(token)) throw new Error("Invalid pi-env token");
    if (this.#stopping) await this.#stopping;
    this.#opening++;
    try {
      if (!this.#vm && !this.#booting) {
        this.#booting = this.#boot().finally(() => {
          this.#booting = undefined;
        });
      }
      const vm = this.#vm ?? (await this.#booting!);
      const proc = await vm.spawn("/usr/lib/kw/pi-env", ["serve", "--token", token], {
        user: DEFAULT_SANDBOX_USER,
        cwd: DEFAULT_SANDBOX_HOME,
        pty: false,
      });
      if (this.#stopping || vm !== this.#vm) {
        await proc.close();
        throw new Error("Sandbox is stopping");
      }
      this.#sessions.add(proc);
      // RPC transfers the output streams to the caller. EOF on stdin ends
      // pi-env; a disconnected caller must also release its guest process.
      this.ctx.waitUntil(stdin.pipeTo(proc.stdin).catch(() => proc.close()));
      this.ctx.waitUntil(
        proc.ended
          .catch((error: unknown) => console.warn("pi-env channel failed", error))
          .finally(() => {
            this.#sessions.delete(proc);
            this.#stopIfUnused();
          }),
      );
      return { stdout: proc.stdout, stderr: proc.stderr };
    } finally {
      this.#opening--;
      this.#stopIfUnused();
    }
  }

  #scheduleSync(): void {
    // sync() can itself cause writes; coalesce those into the current flush.
    if (!this.#vm || this.#syncRunning || this.#stopping) return;
    this.#syncRunning = new Promise<void>((resolve) => setTimeout(resolve, SYNC_DEBOUNCE_MS))
      .then(() => this.sync())
      .catch((error: unknown) => console.warn("Guest sync failed", error))
      .finally(() => {
        this.#syncRunning = undefined;
      });
    this.ctx.waitUntil(this.#syncRunning);
  }

  #stopIfUnused(): void {
    if (this.#vm && !this.#stopping && this.#opening === 0 && this.#sessions.size === 0) {
      this.ctx.waitUntil(this.stop());
    }
  }

  async info() {
    return {
      os: "linux",
      arch: "arm64",
      home: DEFAULT_SANDBOX_HOME,
      tmpdir: "/tmp",
      cwd: DEFAULT_SANDBOX_HOME,
      memoryMiB: DEFAULT_SANDBOX_MEMORY_MIB,
    } as const;
  }

  async sync(): Promise<boolean> {
    const vm = this.#vm;
    if (!vm || vm.kernel.result) return true;
    return vm.sync({ timeout: 5_000 });
  }

  async stop(): Promise<void> {
    return (this.#stopping ??= this.#shutdown().finally(() => {
      this.#stopping = undefined;
    }));
  }

  async #shutdown(): Promise<void> {
    const vm = this.#vm ?? (await this.#booting?.catch(() => undefined));
    if (!vm) return;
    await Promise.allSettled([...this.#sessions].map((proc) => proc.close()));
    await this.#syncRunning;
    if (!vm.kernel.result) {
      // unkernel's vm.sync() requests ksys_sync() but resolves on the next disk
      // flush, which can precede the ext4 journal commit. Wait for sync(2) in
      // the guest before the final flush so vm.stop() can't cut that commit short.
      try {
        const result = await vm.exec("/bin/sync", [], { user: DEFAULT_SANDBOX_USER });
        if (result.exitCode !== 0) console.warn("Guest sync failed", result.stderr);
      } catch (error) {
        console.warn("Guest sync failed", error);
      }
      await this.sync().catch(() => false);
      vm.stop({ reason: "stopped by host" });
      await vm.exited;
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
}
