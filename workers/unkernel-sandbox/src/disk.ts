import {
  bundledBoot,
  CowDisk,
  decodeKwsparse,
  gunzipIfNeeded,
  SparseBase,
  type KwsparseImage,
  type OverlayStore,
  type StoreIndex,
} from "unkernel/web";

const META_KEY = "unkernel:meta";
const INDEX_KEY = "unkernel:index";
const BLOCK_PREFIX = "unkernel:blk:";

interface DiskMeta {
  readonly identity: string;
  readonly uid: string;
  readonly gen: number;
  readonly initialized: boolean;
}

const templateCache = new WeakMap<WebAssembly.Module, Promise<KwsparseImage>>();

function blockKey(blk: number): string {
  return `${BLOCK_PREFIX}${blk}`;
}

function getDataDiskTemplate(module: WebAssembly.Module): Promise<KwsparseImage> {
  let cached = templateCache.get(module);
  if (cached === undefined) {
    cached = (async () => {
      const { datadisk } = bundledBoot(module);
      if (!datadisk) {
        throw new Error("Bundled kernel module does not contain unkernel.datadisk");
      }
      return decodeKwsparse(await gunzipIfNeeded(datadisk));
    })();
    templateCache.set(module, cached);
  }
  return cached;
}

/**
 * Atomic 4 KiB block overlay store backed by Durable Object synchronous KV storage.
 * Maintains a compact `Uint32Array` block index so `open()` and `clear()` never scan block payloads.
 */
export class KvOverlayStore implements OverlayStore {
  readonly name = "do-kv";
  readonly #storage: DurableObjectStorage;
  readonly #kv: SyncKvStorage;
  #keys = new Set<number>();

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
    this.#kv = storage.kv;
  }

  async open(
    identity: string,
    opts?: { onMismatch?: "clear" | "refuse"; write?: boolean },
  ): Promise<StoreIndex> {
    let meta = this.#kv.get<DiskMeta>(META_KEY);

    if (meta !== undefined && meta.identity !== identity) {
      if (opts?.onMismatch === "clear") {
        await this.clear();
        meta = undefined;
      } else {
        return { keys: new Set(), initialized: false, mismatch: meta.identity };
      }
    }

    if (meta === undefined && opts?.write !== false) {
      const initial: DiskMeta = {
        identity,
        uid: crypto.randomUUID(),
        gen: 0,
        initialized: false,
      };
      this.#storage.transactionSync(() => {
        this.#kv.put(META_KEY, initial);
        this.#kv.put(INDEX_KEY, new Uint32Array(0));
      });
      meta = initial;
    }

    const index = this.#kv.get<Uint32Array>(INDEX_KEY);
    this.#keys = new Set(index ?? []);

    return {
      keys: new Set(this.#keys),
      initialized: meta?.initialized === true,
      gen: meta?.gen ?? 0,
      ...(meta?.uid === undefined ? {} : { uid: meta.uid }),
    };
  }

  async getBlocks(blocks: number[]): Promise<Map<number, Uint8Array>> {
    const out = new Map<number, Uint8Array>();
    for (const blk of blocks) {
      const data = this.#kv.get<Uint8Array>(blockKey(blk));
      if (data !== undefined) {
        out.set(blk, data);
      }
    }
    return out;
  }

  async save(
    puts: Array<[number, Uint8Array]>,
    dels: number[],
    meta?: { gen: number },
  ): Promise<void> {
    const nextKeys = new Set(this.#keys);
    let keysChanged = false;

    this.#storage.transactionSync(() => {
      for (const [blk, data] of puts) {
        this.#kv.put(blockKey(blk), data);
        if (!nextKeys.has(blk)) {
          nextKeys.add(blk);
          keysChanged = true;
        }
      }
      for (const blk of dels) {
        this.#kv.delete(blockKey(blk));
        if (nextKeys.delete(blk)) {
          keysChanged = true;
        }
      }
      if (keysChanged) {
        this.#kv.put(INDEX_KEY, Uint32Array.from(nextKeys));
      }
      const prev = this.#kv.get<DiskMeta>(META_KEY);
      if (prev !== undefined) {
        this.#kv.put(META_KEY, {
          ...prev,
          initialized: true,
          gen: meta?.gen ?? prev.gen,
        });
      }
    });

    this.#keys = nextKeys;
  }

  async clear(): Promise<void> {
    clearPersistentDataDisk(this.#storage);
    this.#keys = new Set();
  }
}

export async function openPersistentDataDisk(
  storage: DurableObjectStorage,
  module: WebAssembly.Module,
): Promise<CowDisk> {
  const template = await getDataDiskTemplate(module);
  const base = SparseBase.fromKwsparse(template);
  base.identity = `kwdata:${template.size}`;
  const store = new KvOverlayStore(storage);
  return new CowDisk(base, { store }).open({ onMismatch: "clear" });
}

export function hasPersistentDataDiskData(storage: DurableObjectStorage): boolean {
  const index = storage.kv.get<Uint32Array>(INDEX_KEY);
  return index !== undefined && index.length > 0;
}

export function clearPersistentDataDisk(storage: DurableObjectStorage): void {
  const kv = storage.kv;
  storage.transactionSync(() => {
    const index = kv.get<Uint32Array>(INDEX_KEY);
    if (index !== undefined) {
      for (const blk of index) {
        kv.delete(blockKey(blk));
      }
    }
    kv.delete(INDEX_KEY);
    kv.delete(META_KEY);
  });
}
