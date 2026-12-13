import { DistroDisk, F_RO, type BlockDevice } from "unkernel/web";

export const DEFAULT_DISTRO_ASSET_PATH = "/alpine.erofs";

const distroBytesCache = new Map<string, Promise<Uint8Array>>();

class MemoryReadOnlyDisk implements BlockDevice {
  readonly size: number;
  readonly readOnly = true;
  readonly flags = F_RO;
  readonly blockSize = 4096;
  readonly #bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
    this.size = bytes.byteLength;
  }

  read(off: number, views: Uint8Array[]): void {
    let pos = off;
    for (const view of views) {
      const end = pos + view.byteLength;
      if (end <= this.#bytes.byteLength) {
        view.set(this.#bytes.subarray(pos, end));
      } else if (pos < this.#bytes.byteLength) {
        const available = this.#bytes.byteLength - pos;
        view.set(this.#bytes.subarray(pos, this.#bytes.byteLength), 0);
        view.fill(0, available);
      } else {
        view.fill(0);
      }
      pos = end;
    }
  }

  write(): never {
    throw new Error("Distro image is read-only");
  }
}

function normalizeAssetPath(assetPath: string): string {
  return assetPath.startsWith("/") ? assetPath : `/${assetPath}`;
}

export async function fetchAssetBytes(assets: Fetcher, assetPath: string): Promise<Uint8Array> {
  const normalizedPath = normalizeAssetPath(assetPath);
  const response = await assets.fetch(new URL(normalizedPath, "http://localhost"));
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).trim().slice(0, 200);
    throw new Error(
      `Guest asset "${normalizedPath}" was not found in static ASSETS (HTTP ${response.status}${detail ? `: ${detail}` : ""}).`,
    );
  }
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Load a read-only distro image (e.g. `/alpine.erofs`) from Cloudflare Workers static `ASSETS`
 * into an isolate-scoped in-memory `DistroDisk`. Throws immediately if the asset is missing.
 */
export async function loadDistroFromAssets(
  assets: Fetcher,
  assetPath: string = DEFAULT_DISTRO_ASSET_PATH,
): Promise<DistroDisk> {
  const normalizedPath = normalizeAssetPath(assetPath);
  let bytesPromise = distroBytesCache.get(normalizedPath);
  if (bytesPromise === undefined) {
    bytesPromise = fetchAssetBytes(assets, normalizedPath).catch((error: unknown) => {
      if (distroBytesCache.get(normalizedPath) === bytesPromise) {
        distroBytesCache.delete(normalizedPath);
      }
      throw error;
    });
    distroBytesCache.set(normalizedPath, bytesPromise);
  }

  const bytes = await bytesPromise;
  const diskName = normalizedPath.replace(/^\/+/, "") || "alpine.erofs";
  return DistroDisk.open(new MemoryReadOnlyDisk(bytes), { name: diskName });
}
