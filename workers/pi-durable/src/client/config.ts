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

export function parseConversationIdParam(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function buildProjectUrl(projectId: string, conversationId?: number | null): string {
  const params = new URLSearchParams();
  params.set("id", projectId);
  if (conversationId !== undefined && conversationId !== null) {
    params.set("conversation", String(conversationId));
  }
  return `/project?${params.toString()}`;
}

export function buildProjectSettingsUrl(
  projectId: string,
  conversationId?: number | null,
  hash = "",
): string {
  const params = new URLSearchParams();
  params.set("id", projectId);
  if (conversationId !== undefined && conversationId !== null) {
    params.set("conversation", String(conversationId));
  }
  return `/project/settings?${params.toString()}${hash}`;
}

const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});

export function formatDateTime(epochMs: number): string {
  return dateFormatter.format(new Date(epochMs));
}
