import {
  calculateCost,
  type AssistantImages,
  type ProviderImages,
  type Usage,
} from "@earendil-works/pi-ai";

import { agyEndpoint, AGY_PROJECT_HEADER, AGY_USER_AGENT } from "./core.ts";

type GeminiResponse = {
  responseId: string;
  candidates: {
    content: {
      parts: {
        thought: boolean;
        text: string;
        inlineData: { mimeType: string; data: string };
      }[];
    };
    finishReason: string;
    finishMessage: string;
  }[];
  promptFeedback?: { blockReason?: string; blockReasonMessage?: string };
  usageMetadata: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
};

export const agyImagesApi: ProviderImages = {
  async generateImages(model, context, options): Promise<AssistantImages> {
    const result: AssistantImages = {
      api: model.api,
      provider: model.provider,
      model: model.id,
      output: [],
      stopReason: "stop",
      timestamp: Date.now(),
    };
    const signal = options?.signal;

    try {
      signal?.throwIfAborted();

      // pi-ai carries resolved auth headers on the request options, not on the model.
      const headers = new Headers();
      for (const [name, value] of Object.entries({ ...model.headers, ...options?.headers })) {
        if (value !== null) headers.set(name, value);
      }
      const project = headers.get(AGY_PROJECT_HEADER);
      if (!options?.apiKey || !project) {
        throw new Error("Antigravity 凭证缺失，请重新授权。");
      }

      const httpResponse = await (options.fetch ?? globalThis.fetch)(
        `${agyEndpoint(model.baseUrl)}/v1internal:generateContent`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            "Content-Type": "application/json",
            "User-Agent": AGY_USER_AGENT,
          },
          body: JSON.stringify({
            project,
            model: model.id,
            request: {
              contents: [
                {
                  role: "user",
                  parts: context.input.map((item) =>
                    item.type === "text"
                      ? { text: item.text }
                      : { inlineData: { data: item.data, mimeType: item.mimeType } },
                  ),
                },
              ],
              generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
            },
          }),
          redirect: "error",
          ...(signal === undefined ? {} : { signal }),
        },
      );

      if (!httpResponse.ok) {
        const body = (await httpResponse.json().catch(() => undefined)) as
          | { error?: { message?: string } }
          | undefined;
        const message = body?.error?.message;
        throw new Error(
          `Antigravity 图片请求失败 (HTTP ${httpResponse.status})${message ? `：${message}` : ""}`,
        );
      }

      const wrapped = (await httpResponse.json()) as GeminiResponse & { response?: GeminiResponse };
      const response = wrapped.response ?? wrapped;
      const candidate = response.candidates?.[0];

      for (const part of candidate?.content.parts ?? []) {
        if (part.thought) continue;
        if (part.text) result.output.push({ type: "text", text: part.text });
        if (part.inlineData) result.output.push({ type: "image", ...part.inlineData });
      }
      if (response.responseId) result.responseId = response.responseId;

      if (response.usageMetadata) {
        const raw = response.usageMetadata;
        const usage: Usage = {
          input: raw.promptTokenCount ?? 0,
          output: raw.candidatesTokenCount ?? 0,
          cacheRead: raw.cachedContentTokenCount ?? 0,
          cacheWrite: 0,
          reasoning: raw.thoughtsTokenCount ?? 0,
          totalTokens: raw.totalTokenCount ?? 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        calculateCost(model, usage);
        result.usage = usage;
      }

      if (!result.output.some((block) => block.type === "image")) {
        const reason =
          response.promptFeedback?.blockReasonMessage ||
          response.promptFeedback?.blockReason ||
          candidate?.finishMessage ||
          (candidate?.finishReason === "STOP" ? undefined : candidate?.finishReason);
        throw new Error(`Antigravity 未返回图片${reason ? `：${reason}` : "。"}`);
      }
    } catch (error) {
      result.stopReason = signal?.aborted ? "aborted" : "error";
      result.errorMessage = error instanceof Error ? (error.stack ?? error.message) : String(error);
    }
    return result;
  },
};
