import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";

import { mediaApp } from "@/server/media-route.ts";

export const ALL: APIRoute = (c) => mediaApp.fetch(c.request, env, c.locals.cfContext);
export const prerender = false;
