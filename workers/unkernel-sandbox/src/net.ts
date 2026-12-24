import { resolve4 } from "node:dns/promises";

import { env } from "cloudflare:workers";
import type { NetBackend, NetConnection, NetConnectionEvents } from "unkernel/web";

const CONNECT_TIMEOUT_MS = 20_000;

interface DnsLookupError extends Error {
  code?: string;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function isNotFoundDnsError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return code === "ENOTFOUND" || code === "ENODATA";
}

class CloudflareTcpConnection implements NetConnection {
  readonly #socket: Socket;
  readonly #events: NetConnectionEvents;
  readonly #onDispose: () => void;

  #writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  #reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  #writeChain: Promise<void> = Promise.resolve();
  #buffered = 0;
  #paused = false;
  #resumeResolve: (() => void) | undefined;
  #endedRemote = false;
  #endedLocal = false;
  #closed = false;
  #connectTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    addr: { readonly host: string; readonly port: number },
    events: NetConnectionEvents,
    onDispose: () => void,
  ) {
    this.#events = events;
    this.#onDispose = onDispose;
    this.#socket = env.GATEWAY.connect(
      { hostname: addr.host, port: addr.port },
      { allowHalfOpen: true },
    );

    this.#connectTimer = setTimeout(() => {
      this.#fail(new Error(`TCP connect timeout to ${addr.host}:${addr.port}`));
    }, CONNECT_TIMEOUT_MS);

    void this.#start();
  }

  get buffered(): number {
    return this.#buffered;
  }

  write(data: Uint8Array): void {
    if (this.#closed || this.#endedLocal || data.byteLength === 0) return;
    const copy = data.slice();
    this.#buffered += copy.byteLength;
    this.#writeChain = this.#writeChain.then(async () => {
      if (this.#closed) return;
      try {
        const writer = this.#getWriter();
        await writer.ready;
        if (this.#closed) return;
        await writer.write(copy);
        this.#buffered = Math.max(0, this.#buffered - copy.byteLength);
        if (!this.#closed) {
          this.#events.onDrain();
        }
      } catch (error) {
        this.#fail(toError(error));
      }
    });
  }

  end(): void {
    if (this.#closed || this.#endedLocal) return;
    this.#endedLocal = true;
    this.#writeChain = this.#writeChain.then(async () => {
      if (this.#closed) return;
      try {
        const writer = this.#getWriter();
        await writer.close();
      } catch {
        // Ignore close errors when remote already closed.
      } finally {
        this.#releaseWriter();
      }
      if (this.#endedRemote) {
        this.#finish(null);
      }
    });
  }

  pause(): void {
    this.#paused = true;
  }

  resume(): void {
    if (!this.#paused) return;
    this.#paused = false;
    const resolve = this.#resumeResolve;
    this.#resumeResolve = undefined;
    resolve?.();
  }

  destroy(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#cleanup();
  }

  #getWriter(): WritableStreamDefaultWriter<Uint8Array> {
    if (this.#writer === undefined) {
      this.#writer = this.#socket.writable.getWriter() as WritableStreamDefaultWriter<Uint8Array>;
    }
    return this.#writer;
  }

  #releaseWriter(): void {
    if (this.#writer === undefined) return;
    try {
      this.#writer.releaseLock();
    } catch {
      // Ignore already released writer.
    }
    this.#writer = undefined;
  }

  #clearConnectTimer(): void {
    if (this.#connectTimer !== undefined) {
      clearTimeout(this.#connectTimer);
      this.#connectTimer = undefined;
    }
  }

  async #waitIfPaused(): Promise<void> {
    while (this.#paused && !this.#closed) {
      await new Promise<void>((resolve) => {
        this.#resumeResolve = resolve;
      });
    }
  }

  async #start(): Promise<void> {
    try {
      await this.#socket.opened;
      this.#clearConnectTimer();
      if (this.#closed) return;
      this.#events.onConnect();
    } catch (error) {
      this.#fail(toError(error));
      return;
    }

    void this.#socket.closed.then(
      () => {
        this.#finish(null);
      },
      (error: unknown) => {
        this.#fail(toError(error));
      },
    );

    const reader = this.#socket.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    this.#reader = reader;
    try {
      while (!this.#closed) {
        await this.#waitIfPaused();
        if (this.#closed) break;
        const { done, value } = await reader.read();
        if (this.#closed) break;
        if (done) {
          this.#endedRemote = true;
          this.#events.onEnd();
          if (this.#endedLocal) {
            this.#finish(null);
          }
          break;
        }
        if (value.byteLength > 0) {
          this.#events.onData(value);
        }
      }
    } catch (error) {
      this.#fail(toError(error));
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore already released reader.
      }
      if (this.#reader === reader) {
        this.#reader = undefined;
      }
    }
  }

  #fail(error: Error): void {
    this.#finish(error);
  }

  #finish(error: Error | null): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#cleanup();
    this.#events.onClose(error);
  }

  #cleanup(): void {
    this.#clearConnectTimer();
    this.#paused = false;
    const resolve = this.#resumeResolve;
    this.#resumeResolve = undefined;
    resolve?.();

    const reader = this.#reader;
    this.#reader = undefined;
    if (reader !== undefined) {
      void reader.cancel().catch(() => undefined);
    }

    const writer = this.#writer;
    this.#writer = undefined;
    if (writer !== undefined) {
      void writer.abort().catch(() => undefined);
    }

    void this.#socket.close().catch(() => undefined);
    this.#onDispose();
  }
}

/**
 * Native Cloudflare Workers `NetBackend` for `unkernel` using `cloudflare:sockets` for TCP
 * and `node:dns/promises` (backed by 1.1.1.1 DoH under `nodejs_compat`) for IPv4 lookups.
 */
export function createCloudflareNetBackend(): NetBackend {
  const activeConnections = new Set<CloudflareTcpConnection>();

  return {
    connect(addr, events): NetConnection {
      const conn = new CloudflareTcpConnection(addr, events, () => {
        activeConnections.delete(conn);
      });
      activeConnections.add(conn);
      return conn;
    },

    async lookup(name: string): Promise<string[]> {
      try {
        const addresses = await resolve4(name);
        if (addresses.length === 0) {
          const notFound: DnsLookupError = new Error(`DNS lookup returned no records for ${name}`);
          notFound.code = "ENOTFOUND";
          throw notFound;
        }
        return addresses;
      } catch (error) {
        if (isNotFoundDnsError(error)) {
          const notFound: DnsLookupError = new Error(`Host not found: ${name}`);
          notFound.code = "ENOTFOUND";
          throw notFound;
        }
        throw error;
      }
    },

    close(): void {
      for (const conn of Array.from(activeConnections)) {
        conn.destroy();
      }
      activeConnections.clear();
    },
  };
}
