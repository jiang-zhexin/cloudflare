const PROD_TRUSTED_ORIGINS = ["https://pi.zhexin.org"] as const;

export function isTrustedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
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
