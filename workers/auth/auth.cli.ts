import { DatabaseSync } from "node:sqlite";

import { betterAuth } from "better-auth";

import { authBaseOptions } from "./src/lib/auth-options.ts";

export const auth = betterAuth({
  ...authBaseOptions,
  database: new DatabaseSync(":memory:"),
});
