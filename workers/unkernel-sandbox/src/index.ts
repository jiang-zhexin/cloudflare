import {
  DEFAULT_SANDBOX_CWD,
  DEFAULT_SANDBOX_IDLE_TIMEOUT_MS,
  DEFAULT_SANDBOX_MEMORY_MIB,
  UnkernelSandboxDurableObject,
} from "./sandbox.ts";

export {
  createUnkernelExecutionEnv,
  UnkernelExecutionEnv,
  type UnkernelExecutionEnvOptions,
} from "./execution-env.ts";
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
  DEFAULT_SANDBOX_IDLE_TIMEOUT_MS,
  DEFAULT_SANDBOX_MEMORY_MIB,
  UnkernelSandboxDurableObject,
} from "./sandbox.ts";

export class UnkernelSandbox extends UnkernelSandboxDurableObject<Env> {
  protected override memoryMiB = DEFAULT_SANDBOX_MEMORY_MIB;
  protected override idleTimeoutMs = DEFAULT_SANDBOX_IDLE_TIMEOUT_MS;
  protected override defaultCwd = DEFAULT_SANDBOX_CWD;
}
