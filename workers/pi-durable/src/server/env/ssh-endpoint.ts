import { isHeaderValue } from "@/shared/mcp-headers.ts";

import type { Row as SshHost } from "../../sql/get_env_ssh_host_for_connect.sql";

type SshEndpoint = Pick<
  SshHost,
  "ssh_host" | "ssh_port" | "transport" | "access_client_id" | "access_client_secret"
>;

export function resolveSshEndpoint(
  input: {
    host: string;
    port: number;
    transport: string;
    accessClientId?: string;
    accessClientSecret?: string;
  },
  existing?: SshEndpoint | null,
): SshEndpoint {
  const { host, port, transport, accessClientId, accessClientSecret } = input;
  if (transport === "tcp") {
    return {
      ssh_host: host,
      ssh_port: port,
      transport,
      access_client_id: null,
      access_client_secret: null,
    };
  }

  // undershell interpolates the hostname into https://<hostname>/ for the WebSocket upgrade.
  if (/[\\/:@?#]/.test(host) || !URL.canParse(`https://${host}/`)) {
    throw new Error("请只填写 Tunnel 域名，不要包含协议、端口或路径。");
  }
  const clientId = accessClientId || null;
  const canReuse =
    existing?.transport === transport &&
    existing.ssh_host === host &&
    existing.access_client_id === clientId;
  const secret = accessClientSecret || (canReuse ? existing.access_client_secret : null);
  if (Boolean(clientId) !== Boolean(secret)) {
    throw new Error(
      "请同时填写 Cloudflare Access 的 Client ID 和 Client Secret，或将两项都留空。修改域名或 Client ID 后需重新填写密钥。",
    );
  }
  if (clientId && secret && (!isHeaderValue(clientId) || !isHeaderValue(secret))) {
    throw new Error("Cloudflare Access 凭证不能用于 HTTP 请求头。");
  }
  // The tunnel ingress determines the origin port, not the SSH client.
  return {
    ssh_host: host,
    ssh_port: 22,
    transport,
    access_client_id: clientId,
    access_client_secret: secret,
  };
}

export function sshEndpointInfo(row: {
  transport: string | null;
  access_client_id: string | null;
}) {
  return {
    transport:
      row.transport === "cloudflare-tunnel" ? ("cloudflare-tunnel" as const) : ("tcp" as const),
    accessClientId: row.access_client_id,
  };
}

export function sshConnectOptions(row: SshEndpoint) {
  const {
    ssh_host: host,
    ssh_port: port,
    access_client_id: clientId,
    access_client_secret: clientSecret,
  } = row;
  return {
    host,
    port,
    tunnel:
      row.transport === "cloudflare-tunnel"
        ? {
            hostname: host,
            serviceToken: clientId && clientSecret ? { clientId, clientSecret } : undefined,
          }
        : undefined,
  };
}
