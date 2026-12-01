import { handle } from "@astrojs/cloudflare/handler";

export { Session } from "./server/session.ts";

export default {
  fetch: handle,
} satisfies ExportedHandler<Env>;
