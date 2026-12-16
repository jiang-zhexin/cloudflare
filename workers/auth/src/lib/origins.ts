import { env } from "cloudflare:workers";

export const TRUSTED_ORIGINS: string[] = [env.AUTH_ORIGIN, env.PI_ORIGIN];
