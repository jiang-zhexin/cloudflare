import type {
  FetchFunction,
  ImageModel,
  Model,
  ModelThinkingLevel,
  OAuthCredential,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";

const PROD_ENDPOINT = "https://cloudcode-pa.googleapis.com";
const DAILY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";

export const AGY_PROVIDER_ID = "agy" as const;
export const AGY_PROJECT_HEADER = "x-agy-project";
export const AGY_IMAGE_API = "agy-images" as const;
export const AGY_USER_AGENT =
  "antigravity/acp/1.5.2 (aidev_client; os_type=linux; arch=amd64; proxy_client=antigravity/sdk)";

const ONBOARD_POLL_INTERVAL_MS = 1_000;
const ONBOARD_MAX_ATTEMPTS = 30;

export interface AgyOAuthCredential extends OAuthCredential {
  readonly project: string;
  readonly endpoint: string;
}

type LoadCodeAssistResult = {
  currentTier?: { id?: string };
  paidTier?: { usesGcpTos?: boolean };
  cloudaicompanionProject?: string;
  allowedTiers?: { id?: string }[];
  ineligibleTiers?: { reasonMessage?: string }[];
};

type OnboardOperation = {
  name?: string;
  done?: boolean;
  error?: { message?: string };
};

type AgyModelCatalog = {
  models: Record<
    string,
    {
      displayName?: string;
      maxTokens: number;
      maxOutputTokens: number;
      supportsImages?: boolean;
    }
  >;
  imageGenerationModelIds?: string[];
  agentModelSorts: {
    groups: { modelIds: string[] }[];
  }[];
};

export function agyEndpoint(value: string): string {
  if (value !== PROD_ENDPOINT && value !== DAILY_ENDPOINT) {
    throw new Error("Antigravity 接口地址无效，请重新授权。");
  }
  return value;
}

export function agyCredential(credential: OAuthCredential): AgyOAuthCredential {
  if (
    typeof credential.project !== "string" ||
    credential.project.length === 0 ||
    typeof credential.endpoint !== "string"
  ) {
    throw new Error("Antigravity 凭证不完整，请重新授权。");
  }
  agyEndpoint(credential.endpoint);
  return credential as AgyOAuthCredential;
}

export async function agyJsonRequest<T>(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  fetchImpl: FetchFunction = globalThis.fetch,
): Promise<T> {
  const response = await fetchImpl(url, { ...init, redirect: "error", signal });
  const body = (await response.json().catch(() => undefined)) as
    | {
        error?: string | { message?: string };
        error_description?: string;
      }
    | undefined;

  if (!response.ok) {
    const message =
      body?.error_description ??
      (typeof body?.error === "string" ? body.error : body?.error?.message);
    throw new Error(
      `Antigravity 请求失败 (HTTP ${response.status})${message ? `：${message}` : ""}`,
    );
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Antigravity 返回了无效的 JSON 响应。");
  }
  return body as T;
}

export function agyRpc<T>(
  access: string,
  endpoint: string,
  method: string,
  body: unknown,
  signal: AbortSignal,
  fetchImpl?: FetchFunction,
): Promise<T> {
  return agyJsonRequest<T>(
    `${agyEndpoint(endpoint)}/v1internal:${method}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access}`,
        "Content-Type": "application/json",
        "User-Agent": AGY_USER_AGENT,
      },
      body: JSON.stringify(body),
    },
    signal,
    fetchImpl,
  );
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("已取消"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("已取消"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Resolves the managed Antigravity project and API endpoint for a fresh access token. */
export async function onboardAgy(
  access: string,
  signal: AbortSignal,
  fetchImpl?: FetchFunction,
): Promise<{ project: string; endpoint: string }> {
  const loadCodeAssist = (endpoint: string) =>
    agyRpc<LoadCodeAssistResult>(
      access,
      endpoint,
      "loadCodeAssist",
      { metadata: { ideType: "ANTIGRAVITY" } },
      signal,
      fetchImpl,
    );

  let result = await loadCodeAssist(PROD_ENDPOINT);
  const endpoint = result.paidTier?.usesGcpTos ? PROD_ENDPOINT : DAILY_ENDPOINT;

  if (!result.currentTier || !result.cloudaicompanionProject) {
    if (!result.allowedTiers?.some((tier) => tier.id === "free-tier")) {
      throw new Error(
        result.ineligibleTiers?.find((tier) => tier.reasonMessage)?.reasonMessage ??
          "当前 Google 账号不符合 Antigravity 免费版开通条件。",
      );
    }

    let operation = await agyRpc<OnboardOperation>(
      access,
      endpoint,
      "onboardUser",
      { tierId: "free-tier", metadata: { ideType: "ANTIGRAVITY" } },
      signal,
      fetchImpl,
    );
    const operationName = operation.name;

    for (let attempt = 0; !operation.done; attempt++) {
      if (!operationName) throw new Error("Antigravity 开通流程未返回任务名称。");
      if (attempt === ONBOARD_MAX_ATTEMPTS)
        throw new Error("Antigravity 开通流程超时，请稍后重试。");
      await sleep(ONBOARD_POLL_INTERVAL_MS, signal);
      operation = await agyJsonRequest<OnboardOperation>(
        `${endpoint}/v1internal/${operationName.split("/").map(encodeURIComponent).join("/")}`,
        {
          headers: { Authorization: `Bearer ${access}`, "User-Agent": AGY_USER_AGENT },
        },
        signal,
        fetchImpl,
      );
    }

    if (operation.error) {
      throw new Error(operation.error.message ?? "Antigravity 开通流程失败。");
    }
    result = await loadCodeAssist(endpoint);
  }

  if (typeof result.cloudaicompanionProject !== "string" || !result.cloudaicompanionProject) {
    throw new Error("Antigravity 未返回可用的托管项目。");
  }
  return { project: result.cloudaicompanionProject, endpoint };
}

/** Fetches the Antigravity model catalog and maps it to pi-ai chat and image models. */
export async function fetchAgyModels(
  credential: AgyOAuthCredential,
  signal: AbortSignal,
  fetchImpl?: FetchFunction,
): Promise<(Model<"google-generative-ai"> | ImageModel<typeof AGY_IMAGE_API>)[]> {
  const catalog = await agyRpc<AgyModelCatalog>(
    credential.access,
    credential.endpoint,
    "fetchAvailableModels",
    { project: credential.project },
    signal,
    fetchImpl,
  );

  const backendIds = catalog.agentModelSorts.flatMap((sort) =>
    sort.groups.flatMap((group) => group.modelIds),
  );
  const variants = backendIds.flatMap((id) => {
    const match = /^(.+)-(off|minimal|low|medium|high|xhigh|max)$/.exec(id);
    if (!match) return [];

    const info = catalog.models[id];
    if (info === undefined) return [];

    const modelId = match[1]!;
    const level = match[2] as ModelThinkingLevel;
    return [
      {
        id,
        modelId,
        level,
        name: (info.displayName || modelId).replace(new RegExp(`\\s*\\(${level}\\)\\s*$`, "i"), ""),
        contextWindow: info.maxTokens,
        maxOutputTokens: info.maxOutputTokens,
      },
    ];
  });

  const chatModels = [...Map.groupBy(variants, ({ modelId }) => modelId)].map(
    ([id, levels]): Model<"google-generative-ai"> => {
      const thinkingLevelMap: ThinkingLevelMap = {
        off: null,
        minimal: null,
        low: null,
        medium: null,
        high: null,
        xhigh: null,
        max: null,
        ...Object.fromEntries(levels.map(({ level, id: backendId }) => [level, backendId])),
      };
      return {
        id,
        name: levels[0]!.name,
        provider: AGY_PROVIDER_ID,
        api: "google-generative-ai",
        baseUrl: credential.endpoint,
        reasoning: true,
        thinkingLevelMap,
        input: ["text", "image"],
        contextWindow: levels[0]!.contextWindow,
        maxTokens: levels[0]!.maxOutputTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
    },
  );

  const imageModels =
    catalog.imageGenerationModelIds?.map((id): ImageModel<typeof AGY_IMAGE_API> => {
      const info = catalog.models[id];
      return {
        type: "image",
        id,
        name: info?.displayName || id,
        provider: AGY_PROVIDER_ID,
        api: AGY_IMAGE_API,
        baseUrl: credential.endpoint,
        input: info?.supportsImages ? ["text", "image"] : ["text"],
        output: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
    }) ?? [];

  return [...chatModels, ...imageModels];
}
