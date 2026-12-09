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
  (typeof rpc.api.projects)[":projectId"]["providers"]["$get"],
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
export type CallbackOAuthStartInput = InferRequestType<
  (typeof rpc.api.credentials)["oauth"]["callback"]["start"]["$post"]
>["json"];
export type CallbackOAuthStartResult = InferResponseType<
  (typeof rpc.api.credentials)["oauth"]["callback"]["start"]["$post"],
  200
>;
export type CallbackOAuthCompleteInput = InferRequestType<
  (typeof rpc.api.credentials)["oauth"]["callback"]["complete"]["$post"]
>["json"];
export type CallbackOAuthCompleteResult = InferResponseType<
  (typeof rpc.api.credentials)["oauth"]["callback"]["complete"]["$post"],
  201
>;
export type DeviceOAuthStartInput = InferRequestType<
  (typeof rpc.api.credentials)["oauth"]["device"]["start"]["$post"]
>["json"];
export type DeviceOAuthStartResult = InferResponseType<
  (typeof rpc.api.credentials)["oauth"]["device"]["start"]["$post"],
  200
>;
export type DeviceOAuthPollInput = InferRequestType<
  (typeof rpc.api.credentials)["oauth"]["device"]["poll"]["$post"]
>["json"];
export type DeviceOAuthPollResult = InferResponseType<
  (typeof rpc.api.credentials)["oauth"]["device"]["poll"]["$post"],
  200
>;
export type ProjectListItem = InferResponseType<
  typeof rpc.api.projects.$get,
  200
>["projects"][number];
export type ProjectDetail = InferResponseType<(typeof rpc.api.projects)[":projectId"]["$get"], 200>;
export type ProjectMember = ProjectDetail["members"][number];
export type ProjectBoundCredential = ProjectDetail["credentials"][number];
export type ProjectMcpGrant = ProjectDetail["mcpGrants"][number];
export type ProjectEnvGrant = ProjectDetail["envGrants"][number];
export type ProjectSettings = ProjectDetail["settings"];
export type UserEnvHost = InferResponseType<
  (typeof rpc.api)["env-hosts"]["$get"],
  200
>["hosts"][number];
export type CreateEnvEnrollmentCodeInput = InferRequestType<
  (typeof rpc.api)["env-hosts"]["enrollment-codes"]["$post"]
>["json"];
export type EnvEnrollmentCodeResult = InferResponseType<
  (typeof rpc.api)["env-hosts"]["enrollment-codes"]["$post"],
  201
>;
export type CreateProjectEnvGrantInput = InferRequestType<
  (typeof rpc.api.projects)[":projectId"]["env-grants"]["$post"]
>["json"];
export type UpdateProjectEnvGrantInput = InferRequestType<
  (typeof rpc.api.projects)[":projectId"]["env-grants"][":grantId"]["$patch"]
>["json"];
export type UserMcpServer = InferResponseType<
  (typeof rpc.api)["mcp-servers"]["$get"],
  200
>["servers"][number];
export type CreateMcpServerInput = InferRequestType<
  (typeof rpc.api)["mcp-servers"]["$post"]
>["json"];
export type UpdateMcpServerInput = InferRequestType<
  (typeof rpc.api)["mcp-servers"][":mcpServerId"]["$patch"]
>["json"];
export type UpdateProjectSettingsInput = InferRequestType<
  (typeof rpc.api.projects)[":projectId"]["settings"]["$put"]
>["json"];
export type ModelRef = NonNullable<UpdateProjectSettingsInput["defaultModel"]>;
export type EnabledModelRef = NonNullable<UpdateProjectSettingsInput["enabledModels"]>[number];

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

  listProjectProviders(
    projectId: string,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<InferResponseType<(typeof rpc.api.projects)[":projectId"]["providers"]["$get"], 200>> {
    return unwrap(
      rpc.api.projects[":projectId"].providers.$get(
        {
          param: { projectId },
          query: options?.refresh === true ? { refresh: "1" } : {},
        },
        options?.signal ? { init: { signal: options.signal } } : undefined,
      ),
    );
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

  startCallbackOAuth(
    provider: CallbackOAuthStartInput["provider"],
    signal?: AbortSignal,
  ): Promise<CallbackOAuthStartResult> {
    return unwrap(
      rpc.api.credentials.oauth.callback.start.$post(
        { json: { provider } },
        signal ? { init: { signal } } : undefined,
      ),
    );
  },

  completeCallbackOAuth(
    json: CallbackOAuthCompleteInput,
    signal?: AbortSignal,
  ): Promise<CallbackOAuthCompleteResult> {
    return unwrap(
      rpc.api.credentials.oauth.callback.complete.$post(
        { json },
        signal ? { init: { signal } } : undefined,
      ),
    );
  },

  startDeviceOAuth(
    json: DeviceOAuthStartInput,
    signal?: AbortSignal,
  ): Promise<DeviceOAuthStartResult> {
    return unwrap(
      rpc.api.credentials.oauth.device.start.$post(
        { json },
        signal ? { init: { signal } } : undefined,
      ),
    );
  },

  pollDeviceOAuth(
    json: DeviceOAuthPollInput,
    signal?: AbortSignal,
  ): Promise<DeviceOAuthPollResult> {
    return unwrap(
      rpc.api.credentials.oauth.device.poll.$post(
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

  listMcpServers(
    signal?: AbortSignal,
  ): Promise<InferResponseType<(typeof rpc.api)["mcp-servers"]["$get"], 200>> {
    return unwrap(
      rpc.api["mcp-servers"].$get(undefined, signal ? { init: { signal } } : undefined),
    );
  },

  getMcpServerForEdit(
    mcpServerId: string,
    signal?: AbortSignal,
  ): Promise<
    InferResponseType<(typeof rpc.api)["mcp-servers"][":mcpServerId"]["edit"]["$get"], 200>
  > {
    return unwrap(
      rpc.api["mcp-servers"][":mcpServerId"].edit.$get(
        { param: { mcpServerId } },
        signal ? { init: { signal } } : undefined,
      ),
    );
  },

  createMcpServer(
    json: CreateMcpServerInput,
  ): Promise<InferResponseType<(typeof rpc.api)["mcp-servers"]["$post"], 201>> {
    return unwrap(rpc.api["mcp-servers"].$post({ json }));
  },

  updateMcpServer(
    mcpServerId: string,
    json: UpdateMcpServerInput,
  ): Promise<InferResponseType<(typeof rpc.api)["mcp-servers"][":mcpServerId"]["$patch"], 200>> {
    return unwrap(rpc.api["mcp-servers"][":mcpServerId"].$patch({ param: { mcpServerId }, json }));
  },

  deleteMcpServer(
    mcpServerId: string,
  ): Promise<InferResponseType<(typeof rpc.api)["mcp-servers"][":mcpServerId"]["$delete"], 200>> {
    return unwrap(rpc.api["mcp-servers"][":mcpServerId"].$delete({ param: { mcpServerId } }));
  },

  syncMcpServer(
    mcpServerId: string,
  ): Promise<
    InferResponseType<(typeof rpc.api)["mcp-servers"][":mcpServerId"]["sync"]["$post"], 200>
  > {
    return unwrap(rpc.api["mcp-servers"][":mcpServerId"].sync.$post({ param: { mcpServerId } }));
  },

  startMcpOAuth(
    mcpServerId: string,
  ): Promise<
    InferResponseType<
      (typeof rpc.api)["mcp-servers"][":mcpServerId"]["oauth"]["start"]["$post"],
      200
    >
  > {
    return unwrap(
      rpc.api["mcp-servers"][":mcpServerId"].oauth.start.$post({ param: { mcpServerId } }),
    );
  },

  disconnectMcpOAuth(
    mcpServerId: string,
  ): Promise<
    InferResponseType<(typeof rpc.api)["mcp-servers"][":mcpServerId"]["oauth"]["$delete"], 200>
  > {
    return unwrap(rpc.api["mcp-servers"][":mcpServerId"].oauth.$delete({ param: { mcpServerId } }));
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

  grantProjectMcpServer(
    projectId: string,
    mcpServerId: string,
  ): Promise<
    InferResponseType<(typeof rpc.api.projects)[":projectId"]["mcp-servers"]["$post"], 201>
  > {
    return unwrap(
      rpc.api.projects[":projectId"]["mcp-servers"].$post({
        param: { projectId },
        json: { mcpServerId },
      }),
    );
  },

  revokeProjectMcpServer(
    projectId: string,
    grantId: string,
  ): Promise<
    InferResponseType<
      (typeof rpc.api.projects)[":projectId"]["mcp-servers"][":grantId"]["$delete"],
      200
    >
  > {
    return unwrap(
      rpc.api.projects[":projectId"]["mcp-servers"][":grantId"].$delete({
        param: { projectId, grantId },
      }),
    );
  },

  listEnvHosts(
    signal?: AbortSignal,
  ): Promise<InferResponseType<(typeof rpc.api)["env-hosts"]["$get"], 200>> {
    return unwrap(rpc.api["env-hosts"].$get(undefined, signal ? { init: { signal } } : undefined));
  },

  createEnvEnrollmentCode(
    json: CreateEnvEnrollmentCodeInput = {},
  ): Promise<EnvEnrollmentCodeResult> {
    return unwrap(rpc.api["env-hosts"]["enrollment-codes"].$post({ json }));
  },

  updateEnvHost(
    hostId: string,
    name: string,
  ): Promise<InferResponseType<(typeof rpc.api)["env-hosts"][":hostId"]["$patch"], 200>> {
    return unwrap(rpc.api["env-hosts"][":hostId"].$patch({ param: { hostId }, json: { name } }));
  },

  deleteEnvHost(
    hostId: string,
  ): Promise<InferResponseType<(typeof rpc.api)["env-hosts"][":hostId"]["$delete"], 200>> {
    return unwrap(rpc.api["env-hosts"][":hostId"].$delete({ param: { hostId } }));
  },

  grantProjectEnv(
    projectId: string,
    json: CreateProjectEnvGrantInput,
  ): Promise<
    InferResponseType<(typeof rpc.api.projects)[":projectId"]["env-grants"]["$post"], 201>
  > {
    return unwrap(
      rpc.api.projects[":projectId"]["env-grants"].$post({
        param: { projectId },
        json,
      }),
    );
  },

  updateProjectEnvGrant(
    projectId: string,
    grantId: string,
    json: UpdateProjectEnvGrantInput,
  ): Promise<
    InferResponseType<
      (typeof rpc.api.projects)[":projectId"]["env-grants"][":grantId"]["$patch"],
      200
    >
  > {
    return unwrap(
      rpc.api.projects[":projectId"]["env-grants"][":grantId"].$patch({
        param: { projectId, grantId },
        json,
      }),
    );
  },

  revokeProjectEnvGrant(
    projectId: string,
    grantId: string,
  ): Promise<
    InferResponseType<
      (typeof rpc.api.projects)[":projectId"]["env-grants"][":grantId"]["$delete"],
      200
    >
  > {
    return unwrap(
      rpc.api.projects[":projectId"]["env-grants"][":grantId"].$delete({
        param: { projectId, grantId },
      }),
    );
  },

  resetProjectSandbox(
    projectId: string,
  ): Promise<
    InferResponseType<(typeof rpc.api.projects)[":projectId"]["sandbox"]["reset"]["$post"], 200>
  > {
    return unwrap(
      rpc.api.projects[":projectId"].sandbox.reset.$post({
        param: { projectId },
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
