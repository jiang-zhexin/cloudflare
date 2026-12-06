import { handle } from "@astrojs/cloudflare/handler";

export { EnvRelay } from "./server/env-relay.ts";
export { Session } from "./server/session.ts";

export default {
  fetch: handle,
} satisfies ExportedHandler<Env>;
