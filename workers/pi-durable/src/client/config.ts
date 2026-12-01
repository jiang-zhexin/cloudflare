export const AUTH_ORIGIN = import.meta.env.DEV
  ? "http://localhost:8787"
  : "https://auth.zhexin.org";

export function authLoginUrl(returnTo: string = location.href): string {
  const url = new URL("/login", AUTH_ORIGIN);
  url.searchParams.set("callbackURL", returnTo);
  return url.href;
}

export function redirectToLogin(returnTo?: string): void {
  location.replace(authLoginUrl(returnTo));
}

export function parseAvatarUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value, location.origin);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return url.href;
    }
  } catch {
    // Ignore invalid avatar URLs and fall back to initials.
  }
  return null;
}

const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});

export function formatDateTime(epochMs: number): string {
  return dateFormatter.format(new Date(epochMs));
}
