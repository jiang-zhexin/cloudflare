import { env } from "cloudflare:workers";
import createClient, { mergeHeaders } from "openapi-fetch";

import type { paths as LegacyPaths } from "./generated/api.d.ts";
import type { paths as V0Paths } from "./generated/v0.d.ts";

export type BangumiPaths = LegacyPaths & V0Paths;

export const BGM_API_BASE_URL = "https://api.bgm.tv";
export const BANGUMI_RESOURCE_URL = `${env.MCP_ORIGIN}/bangumi`;
export const DEFAULT_BGM_USER_AGENT = `jiang-zhexin/cloudflare-mcp/1.0.0 (${BANGUMI_RESOURCE_URL})`;

export class BangumiClient {
  public readonly api: ReturnType<typeof createClient<BangumiPaths>>;

  constructor(accessToken: string) {
    const headers = mergeHeaders({
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": DEFAULT_BGM_USER_AGENT,
    });

    this.api = createClient<BangumiPaths>({
      baseUrl: BGM_API_BASE_URL,
      headers,
    });
  }
}
