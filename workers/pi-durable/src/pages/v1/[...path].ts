import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";

import { envGateway } from "@/server/env-gateway.ts";

export const ALL: APIRoute = (c) => envGateway.fetch(c.request, env, c.locals.cfContext);
export const prerender = false;
