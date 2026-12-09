import {
  CodemodeSandboxDurableObject,
  DEFAULT_INTERRUPT_BUDGET,
  DEFAULT_REMOTE_MEMORY_LIMIT_BYTES,
} from "@earendil-works/pi-codemode/cloudflare";

export class CodemodeSandbox extends CodemodeSandboxDurableObject<Env> {
  protected override maxInterruptBudget = DEFAULT_INTERRUPT_BUDGET;
  protected override maxMemoryLimitBytes = DEFAULT_REMOTE_MEMORY_LIMIT_BYTES;
}

const handler: ExportedHandler<Env> = {};
export default handler;
