const PROD_TRUSTED_ORIGINS = ["https://auth.zhexin.org", "https://pi.zhexin.org"] as const;

const DEV_TRUSTED_ORIGIN_PATTERNS = ["http://localhost:*", "http://127.0.0.1:*"] as const;

export const TRUSTED_ORIGINS: string[] = import.meta.env.DEV
  ? [...PROD_TRUSTED_ORIGINS, ...DEV_TRUSTED_ORIGIN_PATTERNS]
  : [...PROD_TRUSTED_ORIGINS];

export function isTrustedOrigin(origin: string): boolean {
  if ((PROD_TRUSTED_ORIGINS as readonly string[]).includes(origin)) {
    return true;
  }
  if (!import.meta.env.DEV) {
    return false;
  }
  try {
    const url = new URL(origin);
    return (
      url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

export function resolveCallbackURL(value: string | null | undefined, fallback = "/"): string {
  if (!value) return fallback;
  if (value.startsWith("/")) {
    if (value.startsWith("//") || value.includes("\\")) return fallback;
    return value;
  }
  try {
    const url = new URL(value);
    return isTrustedOrigin(url.origin) ? url.href : fallback;
  } catch {
    return fallback;
  }
}
