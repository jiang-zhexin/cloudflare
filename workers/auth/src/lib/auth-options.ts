import type { BetterAuthOptions } from "better-auth";

export const authBaseOptions = {
  session: {
    cookieCache: {
      enabled: true,
      maxAge: 5 * 60,
    },
  },
} satisfies Partial<BetterAuthOptions>;
