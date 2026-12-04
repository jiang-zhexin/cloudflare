import { MAX_TAVERN_ASSET_BYTES } from "../../shared/tavern.ts";
import type { NormalizedTavernCard } from "./parser.ts";

const ASSET_KEY_PREFIX = "app:tavern-asset:";
const MAX_MEMORY_CACHE_ENTRIES = 32;

const textEncoder = new TextEncoder();

interface StoredTavernCardAsset {
  readonly kind: "card";
  readonly data: NormalizedTavernCard;
}

async function sha256Hex(input: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", input);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Persists normalized tavern cards inside Durable Object SQLite KV storage
 * (up to 8 MiB per key-value entry) with content-hash deduplication and a small memory cache.
 */
export class TavernAssetStore {
  readonly #storage: DurableObjectStorage;
  readonly #cache = new Map<string, StoredTavernCardAsset>();

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  async putCard(card: NormalizedTavernCard): Promise<string> {
    const asset: StoredTavernCardAsset = { kind: "card", data: card };
    const serialized = JSON.stringify(asset);
    const bytes = textEncoder.encode(serialized);
    if (bytes.byteLength > MAX_TAVERN_ASSET_BYTES) {
      throw new Error("角色卡数据体积超过单条存储上限。");
    }
    const id = await sha256Hex(bytes);
    const key = `${ASSET_KEY_PREFIX}${id}`;

    if (this.#cache.has(id)) {
      return id;
    }

    const stored = await this.#storage.get<StoredTavernCardAsset>(key);
    if (stored === undefined) {
      await this.#storage.put(key, asset);
    }
    this.#remember(id, asset);
    return id;
  }

  async getCard(assetId: string): Promise<NormalizedTavernCard | undefined> {
    const cached = this.#cache.get(assetId);
    if (cached !== undefined) {
      return cached.data;
    }
    const stored = await this.#storage.get<StoredTavernCardAsset>(`${ASSET_KEY_PREFIX}${assetId}`);
    if (stored?.kind === "card") {
      this.#remember(assetId, stored);
      return stored.data;
    }
    return undefined;
  }

  #remember(id: string, asset: StoredTavernCardAsset): void {
    if (this.#cache.has(id)) {
      this.#cache.delete(id);
    } else if (this.#cache.size >= MAX_MEMORY_CACHE_ENTRIES) {
      const oldestKey = this.#cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.#cache.delete(oldestKey);
      }
    }
    this.#cache.set(id, asset);
  }
}
