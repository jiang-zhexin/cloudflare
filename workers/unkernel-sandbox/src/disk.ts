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

import clearDiskBlocks from "./sql/clear_disk_blocks.sql";
import clearDiskMeta from "./sql/clear_disk_meta.sql";
import deleteDiskBlocks from "./sql/delete_disk_blocks.sql";
import getDiskBlocks from "./sql/get_disk_blocks.sql";
import getDiskMeta from "./sql/get_disk_meta.sql";
import hasDiskBlocks from "./sql/has_disk_blocks.sql";
import listDiskBlockKeys from "./sql/list_disk_block_keys.sql";
import putDiskBlock from "./sql/put_disk_block.sql";
import updateDiskMeta from "./sql/update_disk_meta.sql";
import upsertDiskMeta from "./sql/upsert_disk_meta.sql";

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
 * Atomic 4 KiB block overlay store backed by Durable Object synchronous SQLite storage via Reylo.
 */
export class SqlOverlayStore implements OverlayStore {
  readonly name = "do-sql";
  readonly #storage: DurableObjectStorage;
  readonly #sql: SqlStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
    this.#sql = storage.sql;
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
          clearDiskBlocks.runSync(this.#sql);
          upsertDiskMeta.runSync(this.#sql, { identity, uid });
        });
        return { keys: new Set(), initialized: false, gen: 0, uid };
      }
      clearPersistentDataDisk(this.#storage);
      return { keys: new Set(), initialized: false, gen: 0 };
    }

    if (meta === null) {
      if (opts?.write !== false) {
        const uid = crypto.randomUUID();
        upsertDiskMeta.runSync(this.#sql, { identity, uid });
        return { keys: new Set(), initialized: false, gen: 0, uid };
      }
      return { keys: new Set(), initialized: false, gen: 0 };
    }

    const rows = listDiskBlockKeys.runSync(this.#sql);
    return {
      keys: new Set(rows.map((row) => row.blk)),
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
    for (const row of getDiskBlocks.runSync(this.#sql, { blocks })) {
      out.set(row.blk, row.data);
    }
    return out;
  }

  async save(
    puts: Array<[number, Uint8Array]>,
    dels: number[],
    meta?: { gen: number },
  ): Promise<void> {
    this.#storage.transactionSync(() => {
      for (const [blk, data] of puts) {
        putDiskBlock.runSync(this.#sql, { blk, data });
      }
      if (dels.length > 0) {
        deleteDiskBlocks.runSync(this.#sql, { blocks: dels });
      }
      updateDiskMeta.runSync(this.#sql, meta === undefined ? {} : { gen: meta.gen });
    });
  }

  async clear(): Promise<void> {
    clearPersistentDataDisk(this.#storage);
  }
}

export async function openPersistentDataDisk(
  storage: DurableObjectStorage,
  module: WebAssembly.Module,
): Promise<CowDisk> {
  const template = await getDataDiskTemplate(module);
  const base = SparseBase.fromKwsparse(template);
  base.identity = `kwdata:${template.size}`;
  const store = new SqlOverlayStore(storage);
  return new CowDisk(base, { store }).open({ onMismatch: "clear" });
}

export function hasPersistentDataDiskData(storage: DurableObjectStorage): boolean {
  return hasDiskBlocks.runSync(storage.sql);
}

export function clearPersistentDataDisk(storage: DurableObjectStorage): void {
  const sql = storage.sql;
  storage.transactionSync(() => {
    clearDiskBlocks.runSync(sql);
    clearDiskMeta.runSync(sql);
  });
}
