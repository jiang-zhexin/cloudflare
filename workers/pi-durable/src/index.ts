import { handle } from "@astrojs/cloudflare/handler";

export { EnvRelay } from "./server/env-relay.ts";
export { Session } from "./server/session.ts";

const handler: ExportedHandler<Env> = {
  fetch: handle,
};

export default handler;
