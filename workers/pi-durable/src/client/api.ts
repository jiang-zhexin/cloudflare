import { hc, type InferRequestType, type InferResponseType } from "hono/client";

import type { ApiType } from "@/server/api.ts";

import { redirectToLogin } from "./config.ts";

export const rpc = hc<ApiType>("/", {
  init: {
    credentials: "same-origin",
  },
});

export class UnauthorizedError extends Error {
  constructor() {
    super("Unauthorized");
    this.name = "UnauthorizedError";
  }
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export type UserProfile = InferResponseType<typeof rpc.api.me.$get, 200>;
export type ProviderCatalogItem = InferResponseType<
  typeof rpc.api.providers.$get,
  200
>["providers"][number];
export type UserCredential = InferResponseType<
  typeof rpc.api.credentials.$get,
  200
>["credentials"][number];
export type CreateCredentialInput = InferRequestType<typeof rpc.api.credentials.$post>["json"];
export type UpdateCredentialInput = InferRequestType<
  (typeof rpc.api.credentials)[":credentialId"]["$patch"]
>["json"];
export type OpenAICodexDeviceStart = InferResponseType<
  (typeof rpc.api.credentials)["openai-codex"]["device"]["start"]["$post"],
  200
>;
export type OpenAICodexDevicePollInput = InferRequestType<
  (typeof rpc.api.credentials)["openai-codex"]["device"]["poll"]["$post"]
>["json"];
export type OpenAICodexDevicePollResult = InferResponseType<
  (typeof rpc.api.credentials)["openai-codex"]["device"]["poll"]["$post"],
  200
>;
export type ProjectListItem = InferResponseType<
  typeof rpc.api.projects.$get,
  200
>["projects"][number];
export type ProjectDetail = InferResponseType<(typeof rpc.api.projects)[":projectId"]["$get"], 200>;
export type ProjectMember = ProjectDetail["members"][number];
export type ProjectBoundCredential = ProjectDetail["credentials"][number];
export type ProjectSettings = ProjectDetail["settings"];
export type UpdateProjectSettingsInput = InferRequestType<
  (typeof rpc.api.projects)[":projectId"]["settings"]["$put"]
>["json"];
export type ModelRef = NonNullable<
  InferRequestType<
    (typeof rpc.api.projects)[":projectId"]["conversations"][":conversationId"]["model"]["$put"]
  >["json"]["model"]
>;

type HttpResponseLike = {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
};

async function parseErrorMessage(response: HttpResponseLike): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown; message?: unknown };
    if (typeof body.error === "string" && body.error.length > 0) return body.error;
    if (typeof body.message === "string" && body.message.length > 0) return body.message;
  } catch {
    // Response body is not JSON.
  }
  return `请求失败 (${response.status})`;
}

async function unwrap<T>(promise: Promise<HttpResponseLike>): Promise<T> {
  const response = await promise;
  if (response.status === 401) {
    redirectToLogin();
    throw new UnauthorizedError();
  }
  if (!response.ok) {
    throw new ApiError(response.status, await parseErrorMessage(response));
  }
  return (await response.json()) as T;
}

export const apiClient = {
  getMe(signal?: AbortSignal): Promise<UserProfile> {
    return unwrap<UserProfile>(
      rpc.api.me.$get(undefined, signal ? { init: { signal } } : undefined),
    );
  },

  listProviders(
    signal?: AbortSignal,
  ): Promise<InferResponseType<typeof rpc.api.providers.$get, 200>> {
    return unwrap(rpc.api.providers.$get(undefined, signal ? { init: { signal } } : undefined));
  },

  listCredentials(
    signal?: AbortSignal,
  ): Promise<InferResponseType<typeof rpc.api.credentials.$get, 200>> {
    return unwrap(rpc.api.credentials.$get(undefined, signal ? { init: { signal } } : undefined));
  },

  createCredential(
    json: CreateCredentialInput,
  ): Promise<InferResponseType<typeof rpc.api.credentials.$post, 201>> {
    return unwrap(rpc.api.credentials.$post({ json }));
  },

  startOpenAICodexDeviceAuth(signal?: AbortSignal): Promise<OpenAICodexDeviceStart> {
    return unwrap(
      rpc.api.credentials["openai-codex"].device.start.$post(
        undefined,
        signal ? { init: { signal } } : undefined,
      ),
    );
  },

  pollOpenAICodexDeviceAuth(
    json: OpenAICodexDevicePollInput,
    signal?: AbortSignal,
  ): Promise<OpenAICodexDevicePollResult> {
    return unwrap(
      rpc.api.credentials["openai-codex"].device.poll.$post(
        { json },
        signal ? { init: { signal } } : undefined,
      ),
    );
  },

  updateCredential(
    credentialId: string,
    json: UpdateCredentialInput,
  ): Promise<InferResponseType<(typeof rpc.api.credentials)[":credentialId"]["$patch"], 200>> {
    return unwrap(rpc.api.credentials[":credentialId"].$patch({ param: { credentialId }, json }));
  },

  deleteCredential(
    credentialId: string,
  ): Promise<InferResponseType<(typeof rpc.api.credentials)[":credentialId"]["$delete"], 200>> {
    return unwrap(rpc.api.credentials[":credentialId"].$delete({ param: { credentialId } }));
  },

  listProjects(
    signal?: AbortSignal,
  ): Promise<InferResponseType<typeof rpc.api.projects.$get, 200>> {
    return unwrap(rpc.api.projects.$get(undefined, signal ? { init: { signal } } : undefined));
  },

  createProject(name: string): Promise<InferResponseType<typeof rpc.api.projects.$post, 201>> {
    return unwrap(rpc.api.projects.$post({ json: { name } }));
  },

  getProject(projectId: string, signal?: AbortSignal): Promise<ProjectDetail> {
    return unwrap(
      rpc.api.projects[":projectId"].$get(
        { param: { projectId } },
        signal ? { init: { signal } } : undefined,
      ),
    );
  },

  renameProject(
    projectId: string,
    name: string,
  ): Promise<InferResponseType<(typeof rpc.api.projects)[":projectId"]["$patch"], 200>> {
    return unwrap(rpc.api.projects[":projectId"].$patch({ param: { projectId }, json: { name } }));
  },

  deleteProject(
    projectId: string,
  ): Promise<InferResponseType<(typeof rpc.api.projects)[":projectId"]["$delete"], 200>> {
    return unwrap(rpc.api.projects[":projectId"].$delete({ param: { projectId } }));
  },

  updateProjectSettings(
    projectId: string,
    json: UpdateProjectSettingsInput,
  ): Promise<InferResponseType<(typeof rpc.api.projects)[":projectId"]["settings"]["$put"], 200>> {
    return unwrap(rpc.api.projects[":projectId"].settings.$put({ param: { projectId }, json }));
  },

  bindProjectCredential(
    projectId: string,
    providerId: string,
    credentialId: string,
  ): Promise<
    InferResponseType<
      (typeof rpc.api.projects)[":projectId"]["providers"][":providerId"]["$put"],
      200
    >
  > {
    return unwrap(
      rpc.api.projects[":projectId"].providers[":providerId"].$put({
        param: { projectId, providerId },
        json: { credentialId },
      }),
    );
  },

  unbindProjectCredential(
    projectId: string,
    providerId: string,
  ): Promise<
    InferResponseType<
      (typeof rpc.api.projects)[":projectId"]["providers"][":providerId"]["$delete"],
      200
    >
  > {
    return unwrap(
      rpc.api.projects[":projectId"].providers[":providerId"].$delete({
        param: { projectId, providerId },
      }),
    );
  },

  configureConversationModel(
    projectId: string,
    conversationId: number,
    model: ModelRef,
  ): Promise<
    InferResponseType<
      (typeof rpc.api.projects)[":projectId"]["conversations"][":conversationId"]["model"]["$put"],
      200
    >
  > {
    return unwrap(
      rpc.api.projects[":projectId"].conversations[":conversationId"].model.$put({
        param: { projectId, conversationId: String(conversationId) },
        json: { model },
      }),
    );
  },

  addProjectMember(
    projectId: string,
    email: string,
  ): Promise<InferResponseType<(typeof rpc.api.projects)[":projectId"]["members"]["$post"], 201>> {
    return unwrap(
      rpc.api.projects[":projectId"].members.$post({ param: { projectId }, json: { email } }),
    );
  },

  removeProjectMember(
    projectId: string,
    userId: string,
  ): Promise<
    InferResponseType<(typeof rpc.api.projects)[":projectId"]["members"][":userId"]["$delete"], 200>
  > {
    return unwrap(
      rpc.api.projects[":projectId"].members[":userId"].$delete({ param: { projectId, userId } }),
    );
  },
};
