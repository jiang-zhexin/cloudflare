import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";

import { api } from "@/server/api.ts";

export const ALL: APIRoute = (c) => api.fetch(c.request, env, c.locals.cfContext);
export const prerender = false;
