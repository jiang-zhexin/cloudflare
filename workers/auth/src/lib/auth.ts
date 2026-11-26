import { betterAuth } from "better-auth";
import { env, waitUntil } from "cloudflare:workers";

import { authBaseOptions } from "./auth-options.ts";
import { TRUSTED_ORIGINS } from "./origins.ts";

export const auth = betterAuth({
  ...authBaseOptions,
  database: env.DB,
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
  trustedOrigins: TRUSTED_ORIGINS,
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
            domain: ".zhexin.org",
          },
        }),
  },
});
