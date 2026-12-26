import type { Context } from "@earendil-works/chord/context";
import { getOrThrow, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { connectionFetch, openProcess, type Connection } from "@earendil-works/pi-env";
import { PipeTransport, StreamableHttpTransport } from "@earendil-works/pi-mcp";

import type { EnvServer } from "./env-config.ts";
import { createMcpClient } from "./session.ts";

/** Both transports run on the selected machine. No Worker fetch, shell or cloud credential fallback. */
export function createEnvConnection(
  server: EnvServer,
  connection: Connection,
  env: ExecutionEnv,
  context: Context,
) {
  const { protocol, timeout } = server.config;
  const client = createMcpClient({ name: "Zhexin Pi", protocol, timeout });
  if (server.kind === "http") {
    const http = connectionFetch(connection);
    const transport = new StreamableHttpTransport({ url: server.config.url, fetch: http.fetch });
    return {
      client,
      connect: () => client.connect(transport),
      close: () => client.close().finally(() => http.close()),
    };
  }
  const { command, args = [], cwd, env: vars = {} } = server.config;
  const transport = new PipeTransport({
    async open(handlers) {
      const folder = cwd ? getOrThrow(await env.absolutePath(cwd, context)) : env.cwd;
      context.abortSignal?.throwIfAborted();
      return openProcess(connection, {
        ...handlers,
        cwd: folder,
        argv: [command, ...args],
        env: Object.fromEntries(
          Object.entries(vars).filter(([name, value]) => value !== `\${${name}}`),
        ),
      });
    },
  });
  return { client, connect: () => client.connect(transport), close: () => client.close() };
}
