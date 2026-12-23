import type { FetchFunction, OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import {
  assertRadiusCredentialGateway,
  DEFAULT_RADIUS_GATEWAY,
} from "@earendil-works/pi-ai/providers/radius-config";

export const DEVICE_OAUTH_PROVIDER_IDS = [
  "github-copilot",
  "kimi-coding",
  "xai",
  "radius",
] as const;

export type DeviceOAuthProviderId = (typeof DEVICE_OAUTH_PROVIDER_IDS)[number];

export function isDeviceOAuthProviderId(value: string): value is DeviceOAuthProviderId {
  return (DEVICE_OAUTH_PROVIDER_IDS as readonly string[]).includes(value);
}

export class DeviceOAuthInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceOAuthInputError";
  }
}

export interface DeviceOAuthStartResult {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly intervalSeconds: number;
  readonly expiresInSeconds: number;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export type DeviceOAuthPollResult =
  | { readonly status: "pending"; readonly intervalSeconds?: number }
  | {
      readonly status: "complete";
      readonly credential: OAuthCredential;
      readonly accountId?: string;
    }
  | { readonly status: "failed"; readonly message: string };

// RFC 8628 §3.2: wait at least the advertised interval, or five seconds if omitted.
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const DEFAULT_DEVICE_EXPIRY_SECONDS = 15 * 60;
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function trustedHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:") return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function parsePollInterval(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.ceil(value)
    : DEFAULT_POLL_INTERVAL_SECONDS;
}

// RFC 8628 §3.5: slow_down adds five seconds to this and all subsequent waits.
function slowDownInterval(current: number, advertised: unknown): number {
  return Math.max(current + 5, parsePollInterval(advertised));
}

function positiveSeconds(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

function withTimeout(signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

async function readJsonObject(response: Response): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await response.json();
    return asRecord(parsed) ?? {};
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw error;
    return {};
  }
}

function requireStringField(body: Record<string, unknown>, field: string, label: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} response missing valid field: ${field}`);
  }
  return value;
}

function oauthErrorDetail(body: Record<string, unknown>): string {
  const err = typeof body.error === "string" ? body.error : undefined;
  const desc = typeof body.error_description === "string" ? body.error_description : undefined;
  return [err, desc].filter(Boolean).join(": ");
}

// ---------------------------------------------------------------------------
// GitHub Copilot
// ---------------------------------------------------------------------------

const GITHUB_COPILOT_CLIENT_ID = "Iv1.b507a08c87ecfe98";
const GITHUB_COPILOT_API_VERSION = "2026-06-01";
const GITHUB_COPILOT_HEADERS = {
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "Copilot-Integration-Id": "vscode-chat",
} as const;

let cachedKnownCopilotModelIds: ReadonlySet<string> | undefined;
function getKnownCopilotModelIds(): ReadonlySet<string> {
  if (cachedKnownCopilotModelIds !== undefined) return cachedKnownCopilotModelIds;
  cachedKnownCopilotModelIds = new Set(
    githubCopilotProvider()
      .getModels()
      .map((m) => m.id),
  );
  return cachedKnownCopilotModelIds;
}

export function normalizeGitHubEnterpriseDomain(raw?: string): string | undefined {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return undefined;
  let url: URL;
  try {
    url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
  } catch {
    throw new DeviceOAuthInputError("无效的 GitHub Enterprise 域名格式。");
  }
  if (url.protocol !== "https:") {
    throw new DeviceOAuthInputError("GitHub Enterprise 地址必须使用 HTTPS。");
  }
  const host = url.hostname.toLowerCase();
  if (
    host.length === 0 ||
    !host.includes(".") ||
    host === "localhost" ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.includes(":")
  ) {
    throw new DeviceOAuthInputError(
      "请输入有效的 GitHub Enterprise 域名（例如 company.ghe.com）。",
    );
  }
  return host === "github.com" ? undefined : host;
}

function getCopilotUrls(domain: string) {
  return {
    deviceCodeUrl: `https://${domain}/login/device/code`,
    accessTokenUrl: `https://${domain}/login/oauth/access_token`,
    copilotTokenUrl: `https://api.${domain}/copilot_internal/v2/token`,
  };
}

function getCopilotBaseUrl(token: string, enterpriseDomain?: string): string {
  const match = token.match(/proxy-ep=([^;]+)/);
  if (match?.[1]) {
    const apiHost = match[1].replace(/^proxy\./, "api.");
    return `https://${apiHost}`;
  }
  if (enterpriseDomain) {
    return `https://copilot-api.${enterpriseDomain}`;
  }
  return "https://api.individual.githubcopilot.com";
}

function parseCopilotCatalog(raw: unknown, allowPolicyFallback: boolean) {
  const data = asRecord(raw)?.data;
  if (!Array.isArray(data)) {
    throw new Error("Invalid GitHub Copilot models response");
  }
  const accountModels = data.flatMap((rawItem) => {
    const item = asRecord(rawItem);
    const id = item?.id;
    if (!item || typeof id !== "string") return [];
    const capabilities = asRecord(item.capabilities);
    const supports = asRecord(capabilities?.supports);
    if (supports?.tool_calls === false) return [];
    return [
      {
        id,
        type: capabilities?.type,
        pickerEnabled: item.model_picker_enabled === true,
        policyState: asRecord(item.policy)?.state,
      },
    ];
  });

  const classifierModelIds = accountModels
    .filter((m) => m.type === "decisions" && m.policyState !== "disabled")
    .map((m) => m.id);
  const pickerModelIds = accountModels
    .filter((m) => m.pickerEnabled && m.policyState !== "disabled")
    .map((m) => m.id);
  const usePolicyFallback = allowPolicyFallback && pickerModelIds.length === 0;
  const availableModelIds =
    pickerModelIds.length > 0 || !allowPolicyFallback
      ? pickerModelIds
      : accountModels.filter((m) => m.policyState === "enabled").map((m) => m.id);
  const knownIds = getKnownCopilotModelIds();
  const policyModelIds = accountModels
    .filter(
      (m) =>
        m.policyState === "unconfigured" &&
        knownIds.has(m.id) &&
        (m.pickerEnabled || usePolicyFallback),
    )
    .map((m) => m.id);

  return { availableModelIds, classifierModelIds, policyModelIds };
}

async function fetchCopilotModels(
  copilotToken: string,
  enterpriseDomain: string | undefined,
  fetchImpl: FetchFunction,
  signal?: AbortSignal,
) {
  const baseUrl = getCopilotBaseUrl(copilotToken, enterpriseDomain);
  const allowPolicyFallback = baseUrl === "https://api.individual.githubcopilot.com";
  const response = await fetchImpl(`${baseUrl}/models`, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${copilotToken}`,
      ...GITHUB_COPILOT_HEADERS,
      "X-GitHub-Api-Version": GITHUB_COPILOT_API_VERSION,
    },
    signal: withTimeout(signal, 8_000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`GitHub Copilot models request failed (${response.status}): ${text}`);
  }
  return parseCopilotCatalog(await response.json(), allowPolicyFallback);
}

async function enableCopilotPolicyModels(
  copilotToken: string,
  modelIds: readonly string[],
  enterpriseDomain: string | undefined,
  fetchImpl: FetchFunction,
  signal?: AbortSignal,
): Promise<string[]> {
  if (modelIds.length === 0) return [];
  const baseUrl = getCopilotBaseUrl(copilotToken, enterpriseDomain);
  const enabled: string[] = [];
  for (const modelId of modelIds) {
    try {
      const response = await fetchImpl(`${baseUrl}/models/${encodeURIComponent(modelId)}/policy`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${copilotToken}`,
          ...GITHUB_COPILOT_HEADERS,
          "openai-intent": "chat-policy",
          "x-interaction-type": "chat-policy",
        },
        body: JSON.stringify({ state: "enabled" }),
        signal: withTimeout(signal, 5_000),
      });
      if (response.status === 429) break;
      if (response.ok) enabled.push(modelId);
    } catch {
      if (signal?.aborted) break;
    }
  }
  return enabled;
}

async function exchangeGitHubForCopilotToken(
  githubAccessToken: string,
  enterpriseDomain: string | undefined,
  fetchImpl: FetchFunction,
  signal?: AbortSignal,
): Promise<OAuthCredential> {
  const domain = enterpriseDomain ?? "github.com";
  const urls = getCopilotUrls(domain);
  const response = await fetchImpl(urls.copilotTokenUrl, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${githubAccessToken}`,
      ...GITHUB_COPILOT_HEADERS,
    },
    signal: withTimeout(signal),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`GitHub Copilot token exchange failed (${response.status}): ${text}`);
  }
  const raw = await readJsonObject(response);
  const token = requireStringField(raw, "token", "GitHub Copilot token");
  const expiresAt = raw.expires_at;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
    throw new Error("GitHub Copilot token response missing valid expires_at");
  }
  return {
    type: "oauth",
    refresh: githubAccessToken,
    access: token,
    expires: expiresAt * 1000 - REFRESH_SKEW_MS,
    enterpriseUrl: enterpriseDomain,
  };
}

async function startGitHubCopilotDevice(
  enterpriseDomain: string | undefined,
  fetchImpl: FetchFunction,
  signal?: AbortSignal,
): Promise<DeviceOAuthStartResult> {
  const domain = enterpriseDomain ?? "github.com";
  const urls = getCopilotUrls(domain);
  const response = await fetchImpl(urls.deviceCodeUrl, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": GITHUB_COPILOT_HEADERS["User-Agent"],
    },
    body: new URLSearchParams({
      client_id: GITHUB_COPILOT_CLIENT_ID,
      scope: "read:user",
    }),
    signal: withTimeout(signal),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`GitHub Copilot device code request failed (${response.status}): ${text}`);
  }
  const body = await readJsonObject(response);
  const deviceCode = requireStringField(body, "device_code", "GitHub Copilot device code");
  const userCode = requireStringField(body, "user_code", "GitHub Copilot device code");
  const verificationUri = trustedHttpsUrl(body.verification_uri);
  if (!verificationUri) {
    throw new Error("GitHub Copilot device code response returned an untrusted verification_uri");
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    intervalSeconds: parsePollInterval(body.interval),
    expiresInSeconds: positiveSeconds(body.expires_in, DEFAULT_DEVICE_EXPIRY_SECONDS),
    meta: enterpriseDomain === undefined ? undefined : { enterpriseDomain },
  };
}

async function pollGitHubCopilotDevice(
  deviceCode: string,
  meta: Record<string, unknown> | undefined,
  currentInterval: number,
  fetchImpl: FetchFunction,
  signal?: AbortSignal,
): Promise<DeviceOAuthPollResult> {
  const enterpriseDomain =
    typeof meta?.enterpriseDomain === "string" && meta.enterpriseDomain.length > 0
      ? meta.enterpriseDomain
      : undefined;
  const domain = enterpriseDomain ?? "github.com";
  const urls = getCopilotUrls(domain);
  const response = await fetchImpl(urls.accessTokenUrl, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": GITHUB_COPILOT_HEADERS["User-Agent"],
    },
    body: new URLSearchParams({
      client_id: GITHUB_COPILOT_CLIENT_ID,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }),
    signal: withTimeout(signal),
  });
  const body = await readJsonObject(response);
  if (typeof body.access_token === "string" && body.access_token.length > 0) {
    const baseCred = await exchangeGitHubForCopilotToken(
      body.access_token,
      enterpriseDomain,
      fetchImpl,
      signal,
    );
    let availableModelIds: string[] | undefined;
    let availableClassifierModelIds: string[] | undefined;
    try {
      const catalog = await fetchCopilotModels(
        baseCred.access,
        enterpriseDomain,
        fetchImpl,
        signal,
      );
      const enabledIds = await enableCopilotPolicyModels(
        baseCred.access,
        catalog.policyModelIds,
        enterpriseDomain,
        fetchImpl,
        signal,
      );
      availableModelIds = [...new Set([...catalog.availableModelIds, ...enabledIds])];
      availableClassifierModelIds = catalog.classifierModelIds;
    } catch {
      // Proceed even if catalog discovery transiently fails; refresh will populate later.
    }
    const credential: OAuthCredential = {
      ...baseCred,
      availableModelIds,
      availableClassifierModelIds,
    };
    return {
      status: "complete",
      credential,
      accountId: enterpriseDomain,
    };
  }

  const error = typeof body.error === "string" ? body.error : undefined;
  if (error === "authorization_pending") {
    return { status: "pending" };
  }
  if (error === "slow_down") {
    return {
      status: "pending",
      intervalSeconds: slowDownInterval(currentInterval, body.interval),
    };
  }
  if (error === "expired_token") {
    return { status: "failed", message: "授权码已过期，请重新获取。" };
  }
  if (error === "access_denied") {
    return { status: "failed", message: "GitHub 授权已被取消。" };
  }
  const detail = oauthErrorDetail(body);
  return {
    status: "failed",
    message: detail ? `GitHub Copilot 授权失败：${detail}` : "GitHub Copilot 授权失败，请重试。",
  };
}

export function createWorkersGitHubCopilotOAuth(
  fetchImpl: FetchFunction = globalThis.fetch,
): OAuthAuth {
  return {
    name: "GitHub Copilot",
    isSubscription: true,
    loginLabel: "Sign in with GitHub Copilot",
    async login() {
      throw new Error("GitHub Copilot OAuth login is initiated from the dashboard UI.");
    },
    async refresh(credential: OAuthCredential, signal?: AbortSignal): Promise<OAuthCredential> {
      const enterpriseDomain =
        typeof credential.enterpriseUrl === "string" && credential.enterpriseUrl.length > 0
          ? credential.enterpriseUrl
          : undefined;
      const baseCred = await exchangeGitHubForCopilotToken(
        credential.refresh,
        enterpriseDomain,
        fetchImpl,
        signal,
      );
      try {
        const { availableModelIds, classifierModelIds } = await fetchCopilotModels(
          baseCred.access,
          enterpriseDomain,
          fetchImpl,
          signal,
        );
        return {
          ...baseCred,
          availableModelIds,
          availableClassifierModelIds: classifierModelIds,
        };
      } catch {
        return {
          ...baseCred,
          ...(Array.isArray(credential.availableModelIds)
            ? { availableModelIds: credential.availableModelIds }
            : {}),
          ...(Array.isArray(credential.availableClassifierModelIds)
            ? { availableClassifierModelIds: credential.availableClassifierModelIds }
            : {}),
        };
      }
    },
    async toAuth(credential: OAuthCredential) {
      const enterpriseDomain =
        typeof credential.enterpriseUrl === "string" && credential.enterpriseUrl.length > 0
          ? credential.enterpriseUrl
          : undefined;
      return {
        apiKey: credential.access,
        baseUrl: getCopilotBaseUrl(credential.access, enterpriseDomain),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Kimi For Coding
// ---------------------------------------------------------------------------

const KIMI_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const KIMI_OAUTH_HOST = "https://auth.kimi.com";

function parseKimiTokenResponse(body: Record<string, unknown>, operation: string): OAuthCredential {
  const access = requireStringField(body, "access_token", `Kimi Code ${operation}`);
  const refresh = requireStringField(body, "refresh_token", `Kimi Code ${operation}`);
  const expiresIn = body.expires_in;
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error(`Kimi Code ${operation} response missing valid expires_in`);
  }
  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000 - REFRESH_SKEW_MS,
  };
}

async function startKimiCodingDevice(
  fetchImpl: FetchFunction,
  signal?: AbortSignal,
): Promise<DeviceOAuthStartResult> {
  const response = await fetchImpl(`${KIMI_OAUTH_HOST}/api/oauth/device_authorization`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({ client_id: KIMI_CLIENT_ID }),
    signal: withTimeout(signal),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Kimi Code device authorization failed (${response.status}): ${text}`);
  }
  const body = await readJsonObject(response);
  const deviceCode = requireStringField(body, "device_code", "Kimi Code device authorization");
  const userCode = requireStringField(body, "user_code", "Kimi Code device authorization");
  const verificationUri =
    trustedHttpsUrl(body.verification_uri_complete) ?? trustedHttpsUrl(body.verification_uri);
  if (!verificationUri) {
    throw new Error("Kimi Code device authorization returned an untrusted verification URI");
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    intervalSeconds: parsePollInterval(body.interval),
    expiresInSeconds: positiveSeconds(body.expires_in, DEFAULT_DEVICE_EXPIRY_SECONDS),
  };
}

async function pollKimiCodingDevice(
  deviceCode: string,
  currentInterval: number,
  fetchImpl: FetchFunction,
  signal?: AbortSignal,
): Promise<DeviceOAuthPollResult> {
  const response = await fetchImpl(`${KIMI_OAUTH_HOST}/api/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      client_id: KIMI_CLIENT_ID,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }),
    signal: withTimeout(signal),
  });
  const body = await readJsonObject(response);
  if (response.ok) {
    return { status: "complete", credential: parseKimiTokenResponse(body, "token") };
  }
  const error = typeof body.error === "string" ? body.error : undefined;
  if (error === "authorization_pending") return { status: "pending" };
  if (error === "slow_down") {
    return {
      status: "pending",
      intervalSeconds: slowDownInterval(currentInterval, body.interval),
    };
  }
  if (error === "expired_token") {
    return { status: "failed", message: "Kimi Code 授权码已过期，请重新获取。" };
  }
  if (error === "access_denied") {
    return { status: "failed", message: "Kimi Code 授权已被取消。" };
  }
  const detail = oauthErrorDetail(body);
  return {
    status: "failed",
    message: detail ? `Kimi Code 授权失败：${detail}` : `Kimi Code 授权失败 (${response.status})。`,
  };
}

export function createWorkersKimiCodingOAuth(
  fetchImpl: FetchFunction = globalThis.fetch,
): OAuthAuth {
  return {
    name: "Kimi Code (subscription)",
    isSubscription: true,
    loginLabel: "Sign in with Kimi Code",
    async login() {
      throw new Error("Kimi Code OAuth login is initiated from the dashboard UI.");
    },
    async refresh(credential: OAuthCredential, signal?: AbortSignal): Promise<OAuthCredential> {
      const response = await fetchImpl(`${KIMI_OAUTH_HOST}/api/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          client_id: KIMI_CLIENT_ID,
          grant_type: "refresh_token",
          refresh_token: credential.refresh,
        }),
        signal: withTimeout(signal),
      });
      const body = await readJsonObject(response);
      if (!response.ok) {
        const detail = oauthErrorDetail(body);
        throw new Error(
          `Kimi Code token refresh failed (${response.status})${detail ? `: ${detail}` : ""}`,
        );
      }
      return parseKimiTokenResponse(body, "refresh");
    },
    async toAuth(credential: OAuthCredential) {
      return { apiKey: credential.access };
    },
  };
}

// ---------------------------------------------------------------------------
// xAI (SuperGrok / X Premium)
// ---------------------------------------------------------------------------

const XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const XAI_SCOPE = "openid profile email offline_access grok-cli:access api:access";
const XAI_DEVICE_CODE_URL = "https://auth.x.ai/oauth2/device/code";
const XAI_TOKEN_URL = "https://auth.x.ai/oauth2/token";
const XAI_DEFAULT_LIFETIME_SECONDS = 3600;

function parseXaiTokenResponse(
  body: Record<string, unknown>,
  previousRefreshToken?: string,
): OAuthCredential {
  const access = requireStringField(body, "access_token", "xAI OAuth");
  const refresh =
    body.refresh_token === undefined && previousRefreshToken !== undefined
      ? previousRefreshToken
      : requireStringField(body, "refresh_token", "xAI OAuth");
  const expiresIn = positiveSeconds(body.expires_in, XAI_DEFAULT_LIFETIME_SECONDS);
  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000 - REFRESH_SKEW_MS,
  };
}

async function startXaiDevice(
  fetchImpl: FetchFunction,
  signal?: AbortSignal,
): Promise<DeviceOAuthStartResult> {
  const response = await fetchImpl(XAI_DEVICE_CODE_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: XAI_CLIENT_ID,
      scope: XAI_SCOPE,
      referrer: "pi",
    }),
    signal: withTimeout(signal),
  });
  const body = await readJsonObject(response);
  if (!response.ok) {
    const detail = oauthErrorDetail(body);
    throw new Error(
      `xAI device authorization failed (${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  const deviceCode = requireStringField(body, "device_code", "xAI device authorization");
  const userCode = requireStringField(body, "user_code", "xAI device authorization");
  const verificationUri =
    trustedHttpsUrl(body.verification_uri_complete) ?? trustedHttpsUrl(body.verification_uri);
  if (!verificationUri) {
    throw new Error("xAI device authorization returned an untrusted verification URI");
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    intervalSeconds: parsePollInterval(body.interval),
    expiresInSeconds: positiveSeconds(body.expires_in, DEFAULT_DEVICE_EXPIRY_SECONDS),
  };
}

async function pollXaiDevice(
  deviceCode: string,
  currentInterval: number,
  fetchImpl: FetchFunction,
  signal?: AbortSignal,
): Promise<DeviceOAuthPollResult> {
  const response = await fetchImpl(XAI_TOKEN_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: XAI_CLIENT_ID,
      device_code: deviceCode,
    }),
    signal: withTimeout(signal),
  });
  const body = await readJsonObject(response);
  if (response.ok) {
    return { status: "complete", credential: parseXaiTokenResponse(body) };
  }
  const error = typeof body.error === "string" ? body.error : undefined;
  if (error === "authorization_pending") return { status: "pending" };
  if (error === "slow_down") {
    return {
      status: "pending",
      intervalSeconds: slowDownInterval(currentInterval, body.interval),
    };
  }
  if (error === "expired_token") {
    return { status: "failed", message: "xAI 授权码已过期，请重新获取。" };
  }
  if (error === "access_denied" || error === "authorization_denied") {
    return { status: "failed", message: "xAI 授权已被取消。" };
  }
  const detail = oauthErrorDetail(body);
  return {
    status: "failed",
    message: detail ? `xAI 授权失败：${detail}` : `xAI 授权失败 (${response.status})。`,
  };
}

export function createWorkersXaiOAuth(fetchImpl: FetchFunction = globalThis.fetch): OAuthAuth {
  return {
    name: "xAI (Grok/X subscription)",
    isSubscription: true,
    loginLabel: "Sign in with SuperGrok or X Premium",
    async login() {
      throw new Error("xAI OAuth login is initiated from the dashboard UI.");
    },
    async refresh(credential: OAuthCredential, signal?: AbortSignal): Promise<OAuthCredential> {
      const response = await fetchImpl(XAI_TOKEN_URL, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: XAI_CLIENT_ID,
          refresh_token: credential.refresh,
        }),
        signal: withTimeout(signal),
      });
      const body = await readJsonObject(response);
      if (!response.ok) {
        const detail = oauthErrorDetail(body);
        throw new Error(
          `xAI OAuth token refresh failed (${response.status})${detail ? `: ${detail}` : ""}`,
        );
      }
      return parseXaiTokenResponse(body, credential.refresh);
    },
    async toAuth(credential: OAuthCredential) {
      return { apiKey: credential.access };
    },
  };
}

// ---------------------------------------------------------------------------
// Radius Gateway
// ---------------------------------------------------------------------------

const RADIUS_CLIENT_ID = "pi-gateway";
const RADIUS_SCOPE = "gateway offline_access";
const RADIUS_EXPIRY_SKEW_MS = 60_000;

function parseRadiusTokenResponse(body: Record<string, unknown>): OAuthCredential {
  const access = requireStringField(body, "access_token", "Radius OAuth");
  const refresh = requireStringField(body, "refresh_token", "Radius OAuth");
  const expiresIn = positiveSeconds(body.expires_in, 3600);
  const scope = typeof body.scope === "string" && body.scope.length > 0 ? body.scope : undefined;
  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000 - RADIUS_EXPIRY_SKEW_MS,
    gateway: new URL(DEFAULT_RADIUS_GATEWAY).origin,
    scope,
  };
}

async function startRadiusDevice(
  fetchImpl: FetchFunction,
  signal?: AbortSignal,
): Promise<DeviceOAuthStartResult> {
  const response = await fetchImpl(new URL("/v1/oauth/device", DEFAULT_RADIUS_GATEWAY).href, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: RADIUS_CLIENT_ID,
      scope: RADIUS_SCOPE,
    }),
    signal: withTimeout(signal),
  });
  const body = await readJsonObject(response);
  if (!response.ok) {
    const detail = oauthErrorDetail(body);
    throw new Error(
      `Radius device authorization failed (${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  const deviceCode = requireStringField(body, "device_code", "Radius device authorization");
  const userCode = requireStringField(body, "user_code", "Radius device authorization");
  const verificationUri =
    trustedHttpsUrl(body.verification_uri_complete) ?? trustedHttpsUrl(body.verification_uri);
  if (!verificationUri) {
    throw new Error("Radius device authorization returned an untrusted verification URI");
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    intervalSeconds: parsePollInterval(body.interval),
    expiresInSeconds: positiveSeconds(body.expires_in, DEFAULT_DEVICE_EXPIRY_SECONDS),
  };
}

async function pollRadiusDevice(
  deviceCode: string,
  currentInterval: number,
  fetchImpl: FetchFunction,
  signal?: AbortSignal,
): Promise<DeviceOAuthPollResult> {
  const response = await fetchImpl(new URL("/v1/oauth/token", DEFAULT_RADIUS_GATEWAY).href, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: RADIUS_CLIENT_ID,
      device_code: deviceCode,
    }),
    signal: withTimeout(signal),
  });
  const body = await readJsonObject(response);
  if (response.ok) {
    return { status: "complete", credential: parseRadiusTokenResponse(body) };
  }
  const error = typeof body.error === "string" ? body.error : undefined;
  if (error === "authorization_pending") return { status: "pending" };
  if (error === "slow_down") {
    return {
      status: "pending",
      intervalSeconds: slowDownInterval(currentInterval, body.interval),
    };
  }
  if (error === "expired_token") {
    return { status: "failed", message: "Radius 授权码已过期，请重新获取。" };
  }
  if (error === "access_denied") {
    return { status: "failed", message: "Radius 授权已被取消。" };
  }
  const detail = oauthErrorDetail(body);
  return {
    status: "failed",
    message: detail ? `Radius 授权失败：${detail}` : `Radius 授权失败 (${response.status})。`,
  };
}

export function createWorkersRadiusOAuth(fetchImpl: FetchFunction = globalThis.fetch): OAuthAuth {
  return {
    name: "Radius",
    loginLabel: "Sign in with Radius",
    async login() {
      throw new Error("Radius OAuth login is initiated from the dashboard UI.");
    },
    async refresh(credential: OAuthCredential, signal?: AbortSignal): Promise<OAuthCredential> {
      assertRadiusCredentialGateway(credential, DEFAULT_RADIUS_GATEWAY);
      const response = await fetchImpl(new URL("/v1/oauth/token", DEFAULT_RADIUS_GATEWAY).href, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: RADIUS_CLIENT_ID,
          refresh_token: credential.refresh,
        }),
        signal: withTimeout(signal),
      });
      const body = await readJsonObject(response);
      if (!response.ok) {
        const detail = oauthErrorDetail(body);
        throw new Error(
          `Radius OAuth token refresh failed (${response.status})${detail ? `: ${detail}` : ""}`,
        );
      }
      return parseRadiusTokenResponse(body);
    },
    async toAuth(credential: OAuthCredential) {
      assertRadiusCredentialGateway(credential, DEFAULT_RADIUS_GATEWAY);
      return { apiKey: credential.access };
    },
  };
}

// ---------------------------------------------------------------------------
// Unified Device Code dispatcher (called from Hono API routes)
// ---------------------------------------------------------------------------

export async function startDeviceOAuthFlow(
  provider: DeviceOAuthProviderId,
  options?: {
    readonly enterpriseDomain?: string;
    readonly fetchImpl?: FetchFunction;
    readonly signal?: AbortSignal;
  },
): Promise<DeviceOAuthStartResult> {
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  switch (provider) {
    case "github-copilot": {
      const enterpriseDomain = normalizeGitHubEnterpriseDomain(options?.enterpriseDomain);
      return startGitHubCopilotDevice(enterpriseDomain, fetchImpl, options?.signal);
    }
    case "kimi-coding":
      return startKimiCodingDevice(fetchImpl, options?.signal);
    case "xai":
      return startXaiDevice(fetchImpl, options?.signal);
    case "radius":
      return startRadiusDevice(fetchImpl, options?.signal);
  }
}

export async function pollDeviceOAuthFlow(
  provider: DeviceOAuthProviderId,
  input: {
    readonly deviceCode: string;
    readonly currentInterval: number;
    readonly meta?: Record<string, unknown>;
    readonly fetchImpl?: FetchFunction;
    readonly signal?: AbortSignal;
  },
): Promise<DeviceOAuthPollResult> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  try {
    switch (provider) {
      case "github-copilot":
        return await pollGitHubCopilotDevice(
          input.deviceCode,
          input.meta,
          input.currentInterval,
          fetchImpl,
          input.signal,
        );
      case "kimi-coding":
        return await pollKimiCodingDevice(
          input.deviceCode,
          input.currentInterval,
          fetchImpl,
          input.signal,
        );
      case "xai":
        return await pollXaiDevice(
          input.deviceCode,
          input.currentInterval,
          fetchImpl,
          input.signal,
        );
      case "radius":
        return await pollRadiusDevice(
          input.deviceCode,
          input.currentInterval,
          fetchImpl,
          input.signal,
        );
    }
  } catch (error) {
    // RFC 8628 §3.5 recommends exponential backoff on connection timeout.
    if (error instanceof Error && error.name === "TimeoutError") {
      return { status: "pending", intervalSeconds: input.currentInterval * 2 };
    }
    throw error;
  }
}
