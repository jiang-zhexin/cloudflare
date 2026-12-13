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

import clearDiskChunks from "./sql/clear_disk_chunks.sql";
import clearDiskMeta from "./sql/clear_disk_meta.sql";
import deleteDiskChunks from "./sql/delete_disk_chunks.sql";
import getDiskChunks from "./sql/get_disk_chunks.sql";
import getDiskMeta from "./sql/get_disk_meta.sql";
import listDiskChunkMasks from "./sql/list_disk_chunk_masks.sql";
import putDiskChunk from "./sql/put_disk_chunk.sql";
import updateDiskMeta from "./sql/update_disk_meta.sql";
import upsertDiskMeta from "./sql/upsert_disk_meta.sql";

const BLOCK_SIZE = 4096;
/** 64 × 4 KiB = 256 KiB per SQLite row, indexed via two uint32 bitmasks (no BigInt). */
const BLOCKS_PER_CHUNK = 64;
const DEFAULT_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const CACHE_ENTRY_OVERHEAD_BYTES = 256;
const EMPTY_BLOCK = new Uint8Array(0);

interface ChunkMask {
  readonly presentLo: number;
  readonly presentHi: number;
}

interface ChunkRecord extends ChunkMask {
  readonly zeroLo: number;
  readonly zeroHi: number;
  readonly data: Uint8Array;
}

interface ChunkMutations {
  readonly puts: Map<number, Uint8Array>;
  readonly dels: Set<number>;
  touchLo: number;
  touchHi: number;
}

export interface SqlOverlayStoreOptions {
  /** Maximum resident bytes kept in the in-memory chunk LRU cache (default 4 MiB). */
  readonly maxCacheBytes?: number;
}

function chunkIdOf(blk: number): number {
  return Math.floor(blk / BLOCKS_PER_CHUNK);
}

function slotOf(blk: number): number {
  return blk % BLOCKS_PER_CHUNK;
}

function popcount32(x: number): number {
  let v = x >>> 0;
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function addMaskKeys(
  keys: Set<number>,
  chunkId: number,
  presentLo: number,
  presentHi: number,
): void {
  const baseBlk = chunkId * BLOCKS_PER_CHUNK;
  let lo = presentLo >>> 0;
  while (lo !== 0) {
    const lsb = (lo & -lo) >>> 0;
    keys.add(baseBlk + (31 - Math.clz32(lsb)));
    lo = (lo ^ lsb) >>> 0;
  }
  let hi = presentHi >>> 0;
  while (hi !== 0) {
    const lsb = (hi & -hi) >>> 0;
    keys.add(baseBlk + 32 + (31 - Math.clz32(lsb)));
    hi = (hi ^ lsb) >>> 0;
  }
}

function readSlotFromChunk(chunk: ChunkRecord, slot: number): Uint8Array | undefined {
  if (slot < 32) {
    const bit = (1 << slot) >>> 0;
    if ((chunk.presentLo & bit) === 0) return undefined;
    if ((chunk.zeroLo & bit) !== 0) return EMPTY_BLOCK;
    const dataLo = (chunk.presentLo & ~chunk.zeroLo) >>> 0;
    const blockIndex = popcount32((dataLo & ((bit - 1) >>> 0)) >>> 0);
    const offset = blockIndex * BLOCK_SIZE;
    return chunk.data.subarray(offset, offset + BLOCK_SIZE);
  }
  const bit = (1 << (slot - 32)) >>> 0;
  if ((chunk.presentHi & bit) === 0) return undefined;
  if ((chunk.zeroHi & bit) !== 0) return EMPTY_BLOCK;
  const dataLo = (chunk.presentLo & ~chunk.zeroLo) >>> 0;
  const dataHi = (chunk.presentHi & ~chunk.zeroHi) >>> 0;
  const blockIndex = popcount32(dataLo) + popcount32((dataHi & ((bit - 1) >>> 0)) >>> 0);
  const offset = blockIndex * BLOCK_SIZE;
  return chunk.data.subarray(offset, offset + BLOCK_SIZE);
}

function mergeChunk(
  existing: ChunkRecord | undefined,
  mutation: ChunkMutations,
): ChunkRecord | null {
  let presentLo = existing?.presentLo ?? 0;
  let presentHi = existing?.presentHi ?? 0;
  let zeroLo = existing?.zeroLo ?? 0;
  let zeroHi = existing?.zeroHi ?? 0;

  for (const [slot, bytes] of mutation.puts) {
    if (slot < 32) {
      const bit = (1 << slot) >>> 0;
      presentLo = (presentLo | bit) >>> 0;
      zeroLo = bytes.byteLength === 0 ? (zeroLo | bit) >>> 0 : (zeroLo & ~bit) >>> 0;
    } else {
      const bit = (1 << (slot - 32)) >>> 0;
      presentHi = (presentHi | bit) >>> 0;
      zeroHi = bytes.byteLength === 0 ? (zeroHi | bit) >>> 0 : (zeroHi & ~bit) >>> 0;
    }
  }

  for (const slot of mutation.dels) {
    if (slot < 32) {
      const bit = (1 << slot) >>> 0;
      presentLo = (presentLo & ~bit) >>> 0;
      zeroLo = (zeroLo & ~bit) >>> 0;
    } else {
      const bit = (1 << (slot - 32)) >>> 0;
      presentHi = (presentHi & ~bit) >>> 0;
      zeroHi = (zeroHi & ~bit) >>> 0;
    }
  }

  if (presentLo === 0 && presentHi === 0) {
    return null;
  }

  const oldDataLo = existing !== undefined ? (existing.presentLo & ~existing.zeroLo) >>> 0 : 0;
  const oldDataHi = existing !== undefined ? (existing.presentHi & ~existing.zeroHi) >>> 0 : 0;
  const newDataLo = (presentLo & ~zeroLo) >>> 0;
  const newDataHi = (presentHi & ~zeroHi) >>> 0;

  const totalBlocks = popcount32(newDataLo) + popcount32(newDataHi);
  const data = new Uint8Array(totalBlocks * BLOCK_SIZE);

  let oldOffset = 0;
  let newOffset = 0;

  for (let s = 0; s < 32; s++) {
    const bit = (1 << s) >>> 0;
    const inOld = (oldDataLo & bit) !== 0;
    const inNew = (newDataLo & bit) !== 0;
    if (inNew) {
      const putBytes = mutation.puts.get(s);
      if (putBytes !== undefined) {
        data.set(putBytes, newOffset);
      } else if (existing !== undefined) {
        data.set(existing.data.subarray(oldOffset, oldOffset + BLOCK_SIZE), newOffset);
      } else {
        throw new Error(`Missing existing chunk data for slot ${s}`);
      }
      newOffset += BLOCK_SIZE;
    }
    if (inOld) {
      oldOffset += BLOCK_SIZE;
    }
  }

  for (let s = 0; s < 32; s++) {
    const bit = (1 << s) >>> 0;
    const inOld = (oldDataHi & bit) !== 0;
    const inNew = (newDataHi & bit) !== 0;
    if (inNew) {
      const slot = 32 + s;
      const putBytes = mutation.puts.get(slot);
      if (putBytes !== undefined) {
        data.set(putBytes, newOffset);
      } else if (existing !== undefined) {
        data.set(existing.data.subarray(oldOffset, oldOffset + BLOCK_SIZE), newOffset);
      } else {
        throw new Error(`Missing existing chunk data for slot ${slot}`);
      }
      newOffset += BLOCK_SIZE;
    }
    if (inOld) {
      oldOffset += BLOCK_SIZE;
    }
  }

  return { presentLo, presentHi, zeroLo, zeroHi, data };
}

function chunkCacheCost(chunk: ChunkRecord): number {
  return chunk.data.byteLength + CACHE_ENTRY_OVERHEAD_BYTES;
}

class ChunkLruCache {
  readonly #maxBytes: number;
  readonly #entries = new Map<number, ChunkRecord>();
  #bytes = 0;

  constructor(maxBytes: number) {
    this.#maxBytes = Math.max(0, maxBytes);
  }

  get maxBytes(): number {
    return this.#maxBytes;
  }

  peek(chunkId: number): ChunkRecord | undefined {
    return this.#entries.get(chunkId);
  }

  get(chunkId: number): ChunkRecord | undefined {
    const value = this.#entries.get(chunkId);
    if (value === undefined) return undefined;
    this.#entries.delete(chunkId);
    this.#entries.set(chunkId, value);
    return value;
  }

  set(chunkId: number, chunk: ChunkRecord): void {
    const existing = this.#entries.get(chunkId);
    if (existing !== undefined) {
      this.#bytes -= chunkCacheCost(existing);
      this.#entries.delete(chunkId);
    }

    const cost = chunkCacheCost(chunk);
    if (this.#maxBytes === 0 || cost > this.#maxBytes) {
      return;
    }

    this.#entries.set(chunkId, chunk);
    this.#bytes += cost;

    while (this.#bytes > this.#maxBytes) {
      const oldest = this.#entries.entries().next();
      if (oldest.done) break;
      const [oldKey, oldValue] = oldest.value;
      this.#entries.delete(oldKey);
      this.#bytes -= chunkCacheCost(oldValue);
    }
  }

  delete(chunkId: number): void {
    const existing = this.#entries.get(chunkId);
    if (existing === undefined) return;
    this.#entries.delete(chunkId);
    this.#bytes -= chunkCacheCost(existing);
  }

  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }
}

const templateCache = new WeakMap<WebAssembly.Module, Promise<KwsparseImage>>();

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
 * Atomic sparse 256 KiB chunked overlay store (64 × 4 KiB blocks per row) backed by
 * Durable Object synchronous SQLite storage via Reylo, with a byte-bounded chunk LRU cache.
 */
export class SqlOverlayStore implements OverlayStore {
  readonly name = "do-sql";
  readonly #storage: DurableObjectStorage;
  readonly #sql: SqlStorage;
  readonly #index = new Map<number, ChunkMask>();
  readonly #cache: ChunkLruCache;
  #indexLoaded = false;

  constructor(storage: DurableObjectStorage, options?: SqlOverlayStoreOptions) {
    this.#storage = storage;
    this.#sql = storage.sql;
    this.#cache = new ChunkLruCache(options?.maxCacheBytes ?? DEFAULT_CACHE_MAX_BYTES);
  }

  #resetMemoryState(indexLoaded: boolean): void {
    this.#index.clear();
    this.#cache.clear();
    this.#indexLoaded = indexLoaded;
  }

  async open(
    identity: string,
    opts?: { onMismatch?: "clear" | "refuse"; write?: boolean },
  ): Promise<StoreIndex> {
    const meta = getDiskMeta.runSync(this.#sql);

    if (meta !== null && meta.identity !== identity) {
      if (opts?.onMismatch !== "clear") {
        return { keys: new Set(), initialized: false, mismatch: meta.identity };
      }
      if (opts.write !== false) {
        const uid = crypto.randomUUID();
        this.#storage.transactionSync(() => {
          clearDiskChunks.runSync(this.#sql);
          upsertDiskMeta.runSync(this.#sql, { identity, uid });
        });
        this.#resetMemoryState(true);
        return { keys: new Set(), initialized: false, gen: 0, uid };
      }
      clearPersistentDataDisk(this.#storage);
      this.#resetMemoryState(true);
      return { keys: new Set(), initialized: false, gen: 0 };
    }

    if (meta === null) {
      if (opts?.write !== false) {
        const uid = crypto.randomUUID();
        upsertDiskMeta.runSync(this.#sql, { identity, uid });
        this.#resetMemoryState(true);
        return { keys: new Set(), initialized: false, gen: 0, uid };
      }
      this.#resetMemoryState(true);
      return { keys: new Set(), initialized: false, gen: 0 };
    }

    this.#resetMemoryState(false);
    const keys = new Set<number>();
    for (const row of listDiskChunkMasks.runSync(this.#sql)) {
      const presentLo = row.present_lo >>> 0;
      const presentHi = row.present_hi >>> 0;
      if (presentLo === 0 && presentHi === 0) continue;
      this.#index.set(row.chunk_id, { presentLo, presentHi });
      addMaskKeys(keys, row.chunk_id, presentLo, presentHi);
    }
    this.#indexLoaded = true;

    return {
      keys,
      initialized: meta.initialized === 1,
      gen: meta.gen,
      uid: meta.uid,
    };
  }

  async getBlocks(blocks: number[]): Promise<Map<number, Uint8Array>> {
    const out = new Map<number, Uint8Array>();
    if (blocks.length === 0) {
      return out;
    }

    const byChunk = new Map<number, number[]>();
    for (const blk of blocks) {
      const chunkId = chunkIdOf(blk);
      let list = byChunk.get(chunkId);
      if (list === undefined) {
        list = [];
        byChunk.set(chunkId, list);
      }
      list.push(blk);
    }

    const loaded = new Map<number, ChunkRecord>();
    const missChunkIds: number[] = [];

    for (const chunkId of byChunk.keys()) {
      const cached = this.#cache.get(chunkId);
      if (cached !== undefined) {
        loaded.set(chunkId, cached);
      } else {
        missChunkIds.push(chunkId);
      }
    }

    if (missChunkIds.length > 0) {
      for (const row of getDiskChunks.runSync(this.#sql, { chunkIds: missChunkIds })) {
        const chunk: ChunkRecord = {
          presentLo: row.present_lo >>> 0,
          presentHi: row.present_hi >>> 0,
          zeroLo: row.zero_lo >>> 0,
          zeroHi: row.zero_hi >>> 0,
          data: row.data,
        };
        loaded.set(row.chunk_id, chunk);
        this.#cache.set(row.chunk_id, chunk);
      }
    }

    for (const [chunkId, chunkBlocks] of byChunk) {
      const chunk = loaded.get(chunkId);
      if (chunk === undefined) continue;
      for (const blk of chunkBlocks) {
        const value = readSlotFromChunk(chunk, slotOf(blk));
        if (value !== undefined) {
          out.set(blk, value);
        }
      }
    }

    return out;
  }

  async save(
    puts: Array<[number, Uint8Array]>,
    dels: number[],
    meta?: { gen: number },
  ): Promise<void> {
    const mutations = new Map<number, ChunkMutations>();

    const getMutation = (chunkId: number): ChunkMutations => {
      let mutation = mutations.get(chunkId);
      if (mutation === undefined) {
        mutation = { puts: new Map(), dels: new Set(), touchLo: 0, touchHi: 0 };
        mutations.set(chunkId, mutation);
      }
      return mutation;
    };

    for (const [blk, data] of puts) {
      if (data.byteLength !== 0 && data.byteLength !== BLOCK_SIZE) {
        throw new Error(`Invalid block size ${data.byteLength} for block ${blk}`);
      }
      const chunkId = chunkIdOf(blk);
      const slot = slotOf(blk);
      const mutation = getMutation(chunkId);
      mutation.puts.set(slot, data);
      if (slot < 32) {
        mutation.touchLo = (mutation.touchLo | ((1 << slot) >>> 0)) >>> 0;
      } else {
        mutation.touchHi = (mutation.touchHi | ((1 << (slot - 32)) >>> 0)) >>> 0;
      }
    }

    for (const blk of dels) {
      const chunkId = chunkIdOf(blk);
      const slot = slotOf(blk);
      const mutation = getMutation(chunkId);
      mutation.puts.delete(slot);
      mutation.dels.add(slot);
      if (slot < 32) {
        mutation.touchLo = (mutation.touchLo | ((1 << slot) >>> 0)) >>> 0;
      } else {
        mutation.touchHi = (mutation.touchHi | ((1 << (slot - 32)) >>> 0)) >>> 0;
      }
    }

    const cachedExisting = new Map<number, ChunkRecord>();
    const needFetch: number[] = [];

    for (const [chunkId, mutation] of mutations) {
      const cached = this.#cache.peek(chunkId);
      if (cached !== undefined) {
        cachedExisting.set(chunkId, cached);
        continue;
      }
      if (this.#indexLoaded) {
        const mask = this.#index.get(chunkId);
        if (mask === undefined) {
          // New chunk: no existing slots to preserve.
          continue;
        }
        const untouchedLo = (mask.presentLo & ~mutation.touchLo) >>> 0;
        const untouchedHi = (mask.presentHi & ~mutation.touchHi) >>> 0;
        if (untouchedLo === 0 && untouchedHi === 0) {
          // Every previously stored slot in this chunk is overwritten or deleted.
          continue;
        }
      }
      needFetch.push(chunkId);
    }

    const writtenMasks = new Map<number, ChunkMask>();
    const deletedChunkIds: number[] = [];
    const pendingCache = new Map<number, ChunkRecord>();
    let pendingCacheBytes = 0;

    this.#storage.transactionSync(() => {
      const fetched = new Map<number, ChunkRecord>();
      if (needFetch.length > 0) {
        for (const row of getDiskChunks.runSync(this.#sql, { chunkIds: needFetch })) {
          fetched.set(row.chunk_id, {
            presentLo: row.present_lo >>> 0,
            presentHi: row.present_hi >>> 0,
            zeroLo: row.zero_lo >>> 0,
            zeroHi: row.zero_hi >>> 0,
            data: row.data,
          });
        }
      }

      for (const [chunkId, mutation] of mutations) {
        const existing = cachedExisting.get(chunkId) ?? fetched.get(chunkId);
        const merged = mergeChunk(existing, mutation);
        if (merged === null) {
          deletedChunkIds.push(chunkId);
          continue;
        }

        putDiskChunk.runSync(this.#sql, {
          chunkId,
          presentLo: merged.presentLo,
          presentHi: merged.presentHi,
          zeroLo: merged.zeroLo,
          zeroHi: merged.zeroHi,
          data: merged.data,
        });

        writtenMasks.set(chunkId, {
          presentLo: merged.presentLo,
          presentHi: merged.presentHi,
        });

        const cost = chunkCacheCost(merged);
        if (this.#cache.maxBytes > 0 && cost <= this.#cache.maxBytes) {
          pendingCache.set(chunkId, merged);
          pendingCacheBytes += cost;
          while (pendingCacheBytes > this.#cache.maxBytes) {
            const oldest = pendingCache.entries().next();
            if (oldest.done) break;
            const [oldKey, oldValue] = oldest.value;
            pendingCache.delete(oldKey);
            pendingCacheBytes -= chunkCacheCost(oldValue);
          }
        }
      }

      if (deletedChunkIds.length > 0) {
        deleteDiskChunks.runSync(this.#sql, { chunkIds: deletedChunkIds });
      }

      updateDiskMeta.runSync(this.#sql, meta === undefined ? {} : { gen: meta.gen });
    });

    // Apply in-memory index and LRU updates only after the SQLite transaction commits.
    for (const chunkId of deletedChunkIds) {
      this.#index.delete(chunkId);
      this.#cache.delete(chunkId);
    }

    for (const [chunkId, mask] of writtenMasks) {
      this.#index.set(chunkId, mask);
      if (!pendingCache.has(chunkId)) {
        this.#cache.delete(chunkId);
      }
    }

    for (const [chunkId, chunk] of pendingCache) {
      this.#cache.set(chunkId, chunk);
    }
  }

  async clear(): Promise<void> {
    clearPersistentDataDisk(this.#storage);
    this.#resetMemoryState(true);
  }
}

export async function openPersistentDataDisk(
  storage: DurableObjectStorage,
  module: WebAssembly.Module,
  onWrite: () => void,
): Promise<CowDisk> {
  const template = await getDataDiskTemplate(module);
  const base = SparseBase.fromKwsparse(template);
  base.identity = `kwdata:${template.size}`;
  const store = new SqlOverlayStore(storage);
  // Observe the guest block device rather than treating pi-env output or
  // keepalives as filesystem mutations. CowDisk.discard calls writeZeroes.
  class ProjectDisk extends CowDisk {
    override write(off: number, views: Uint8Array[]) {
      const result = super.write(off, views);
      onWrite();
      return result;
    }

    override writeZeroes(off: number, len: number) {
      const result = super.writeZeroes(off, len);
      onWrite();
      return result;
    }
  }
  return new ProjectDisk(base, { store }).open({ onMismatch: "clear" });
}

export function clearPersistentDataDisk(storage: DurableObjectStorage): void {
  const sql = storage.sql;
  storage.transactionSync(() => {
    clearDiskChunks.runSync(sql);
    clearDiskMeta.runSync(sql);
  });
}
