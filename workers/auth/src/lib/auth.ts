import { betterAuth } from "better-auth";
import { env, waitUntil } from "cloudflare:workers";

import { TRUSTED_ORIGINS } from "./origins.ts";

export const auth = betterAuth({
  database: env.DB,
  baseURL: env.AUTH_ORIGIN,
  secret: env.BETTER_AUTH_SECRET,
  trustedOrigins: TRUSTED_ORIGINS,
  session: {
    cookieCache: {
      enabled: true,
      maxAge: 5 * 60,
    },
  },
  socialProviders: {
    github: {
      clientId: env.GITHUB_CLIENT_ID,
      clientSecret: env.GITHUB_CLIENT_SECRET,
      overrideUserInfoOnSignIn: true,
    },
  },
  advanced: {
    ipAddress: {
      ipAddressHeaders: ["cf-connecting-ip"],
    },
    backgroundTasks: {
      handler: waitUntil,
    },
    ...(import.meta.env.DEV
      ? {}
      : {
          crossSubDomainCookies: {
            enabled: true,
            domain: env.COOKIE_DOMAIN,
          },
        }),
  },
});
