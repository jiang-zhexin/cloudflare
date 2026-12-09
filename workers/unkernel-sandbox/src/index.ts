import { DEFAULT_DISTRO_ASSET_PATH } from "./distro.ts";
import {
  DEFAULT_SANDBOX_CWD,
  DEFAULT_SANDBOX_HOME,
  DEFAULT_SANDBOX_IDLE_TIMEOUT_MS,
  DEFAULT_SANDBOX_MEMORY_MIB,
  DEFAULT_SANDBOX_USER,
  UnkernelSandboxDurableObject,
} from "./sandbox.ts";

export { DEFAULT_DISTRO_ASSET_PATH, loadDistroFromAssets } from "./distro.ts";
export {
  createUnkernelExecutionEnv,
  UnkernelExecutionEnv,
  type UnkernelExecutionEnvOptions,
} from "./execution-env.ts";
export { createCloudflareNetBackend } from "./net.ts";
export type {
  SandboxExecRequest,
  SandboxExecResult,
  SandboxExecutionErrorData,
  SandboxFileErrorData,
  SandboxInfo,
  SandboxOpenReaderResult,
  SandboxOutputCallback,
  SandboxResult,
  SandboxWatchSnapshot,
  UnkernelSandboxRpc,
} from "./protocol.ts";
export {
  DEFAULT_SANDBOX_CWD,
  DEFAULT_SANDBOX_HOME,
  DEFAULT_SANDBOX_IDLE_TIMEOUT_MS,
  DEFAULT_SANDBOX_MEMORY_MIB,
  DEFAULT_SANDBOX_USER,
  UnkernelSandboxDurableObject,
  type UnkernelSandboxEnv,
} from "./sandbox.ts";

export class UnkernelSandbox extends UnkernelSandboxDurableObject<Env> {
  protected override memoryMiB = DEFAULT_SANDBOX_MEMORY_MIB;
  protected override idleTimeoutMs = DEFAULT_SANDBOX_IDLE_TIMEOUT_MS;
  protected override distroAssetPath = DEFAULT_DISTRO_ASSET_PATH;
  protected override guestUser = DEFAULT_SANDBOX_USER;
  protected override defaultHome = DEFAULT_SANDBOX_HOME;
  protected override defaultCwd = DEFAULT_SANDBOX_CWD;
}

const handler: ExportedHandler<Env> = {};
export default handler;
