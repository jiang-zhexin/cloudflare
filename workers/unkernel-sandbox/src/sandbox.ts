import { DurableObject } from "cloudflare:workers";
import { migrate } from "reylo";
import unkernelWasm from "unkernel/unkernel.wasm";
import { createKernel, NetStack, type KernelInstance, type Subprocess } from "unkernel/web";

import { clearPersistentDataDisk, openPersistentDataDisk } from "./disk.ts";
import { DEFAULT_DISTRO_ASSET_PATH, fetchAssetBytes, loadDistroFromAssets } from "./distro.ts";
import { createCloudflareNetBackend } from "./net.ts";

export const DEFAULT_SANDBOX_MEMORY_MIB = 64;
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

/**
 * Durable Object hosting an Alpine Linux VM via `unkernel` with persistent ext4 storage in DO SQLite
 * and native outbound TCP/DNS networking.
 */
export class UnkernelSandboxDurableObject extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(this.ctx.storage);
  }

  /** Guest memory in MiB. Keep well below Cloudflare's 128 MiB isolate limit. */
  protected memoryMiB = DEFAULT_SANDBOX_MEMORY_MIB;
  /** Path of the read-only distro image inside static `ASSETS`. */
  protected distroAssetPath = DEFAULT_DISTRO_ASSET_PATH;
  /** Guest user account used for file operations and command execution. */
  protected guestUser = DEFAULT_SANDBOX_USER;
  /** Home directory inside the guest. */
  protected defaultHome = DEFAULT_SANDBOX_HOME;
  /** Default working directory inside the guest (persisted on the Alpine overlay). */
  protected defaultCwd = DEFAULT_SANDBOX_CWD;

  #vm: KernelInstance | undefined;
  #booting: Promise<KernelInstance> | undefined;
  #stopping: Promise<void> | undefined;
  #opening = 0;
  readonly #sessions = new Set<Subprocess>();
  #syncRunning: Promise<unknown> | undefined;

  async #boot(): Promise<KernelInstance> {
    disableWorkerdWaitAsync();
    const [distro, initrd, dataDisk] = await Promise.all([
      loadDistroFromAssets(this.env.ASSETS, this.distroAssetPath),
      fetchAssetBytes(this.env.ASSETS, "/initrd.cpio"),
      openPersistentDataDisk(this.ctx.storage, unkernelWasm, () => this.#scheduleSync()),
    ]);
    const backend = createCloudflareNetBackend();
    let vm: KernelInstance;
    try {
      vm = await createKernel({
        kernel: unkernelWasm,
        initrd,
        memoryMiB: this.memoryMiB,
        jit: false,
        distro,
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
      const cwd = await vm.exec("mkdir", ["-p", "--", this.defaultCwd], { user: this.guestUser });
      if (cwd.exitCode !== 0) throw new Error(`Failed to prepare workspace: ${cwd.stderr}`);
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
  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== "/internal/channel")
      return new Response(null, { status: 404 });
    const token = request.headers.get("x-pi-env-token");
    if (
      request.headers.get("Upgrade")?.toLowerCase() !== "websocket" ||
      !token ||
      !/^[a-f0-9]{32}$/.test(token)
    ) {
      return Response.json({ error: "Invalid pi-env channel" }, { status: 400 });
    }
    if (this.#stopping) await this.#stopping;
    this.#opening++;
    try {
      if (!this.#vm && !this.#booting) {
        this.#booting = this.#boot().finally(() => {
          this.#booting = undefined;
        });
      }
      const vm = this.#vm ?? (await this.#booting!);
      const proc = await vm.spawn("/usr/local/bin/pi-env", ["serve", "--token", token], {
        user: this.guestUser,
        cwd: this.defaultCwd,
        pty: false,
      });
      if (this.#stopping || vm !== this.#vm) {
        await proc.close();
        return new Response(null, { status: 503 });
      }
      const { 0: client, 1: server } = new WebSocketPair();
      this.#sessions.add(proc);
      this.ctx.waitUntil(this.#bridge(server, proc));
      return new Response(null, { status: 101, webSocket: client });
    } finally {
      this.#opening--;
      this.#stopIfUnused();
    }
  }

  async #bridge(socket: WebSocket, proc: Subprocess): Promise<void> {
    const input = proc.stdin.getWriter();
    const abort = () => {
      void proc.close().catch(() => undefined);
    };
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", ({ data }) => {
      if (!(data instanceof ArrayBuffer)) return abort();
      // The stream writer serializes frames even when multiple messages arrive in one turn.
      void input.write(new Uint8Array(data)).catch(abort);
    });
    socket.addEventListener("close", () => {
      void input.close().catch(abort);
    });
    socket.addEventListener("error", abort);
    socket.accept();
    const pump = async (stream: ReadableStream<Uint8Array>, send: (chunk: Uint8Array) => void) => {
      for await (const chunk of stream) {
        if (socket.readyState === WebSocket.OPEN) send(chunk);
      }
    };
    const decoder = new TextDecoder();
    try {
      await Promise.all([
        pump(proc.stdout, (chunk) => socket.send(chunk)),
        pump(proc.stderr, (chunk) => socket.send(decoder.decode(chunk, { stream: true }))),
        proc.ended,
      ]);
    } catch (error) {
      console.warn("pi-env channel closed", error);
    } finally {
      if (socket.readyState === WebSocket.OPEN) socket.close(1000, "pi-env exited");
      await proc.close().catch(() => undefined);
      this.#sessions.delete(proc);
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
      home: this.defaultHome,
      tmpdir: "/tmp",
      cwd: this.defaultCwd,
      memoryMiB: this.memoryMiB,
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
