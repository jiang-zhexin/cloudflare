import { posix, win32 } from "node:path";

import {
  remoteToolsDir,
  type RemotePlatform,
  type Transport,
  type TransportEvents,
} from "@earendil-works/pi-env";
import {
  AuthenticationError,
  connect,
  fingerprintOf,
  openSocket,
  openTunnel,
  parsePrivateKey,
  readHostKey,
  type SshClient,
  type TunnelOptions,
} from "@workeryard/undershell/workers";

const HEX = "0123456789abcdef";

const PROBE_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 15_000;
const COMMAND_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 180_000;
const KEEPALIVE_INTERVAL_MS = 15_000;
const KEEPALIVE_MAX_MISSED = 3;

const POSIX_UPLOAD_CHUNK_BYTES = 64 * 1024;
// Multiple of 3 bytes so each chunk encodes to Base64 without intermediate padding.
const WINDOWS_UPLOAD_CHUNK_BYTES = 57 * 1024;

/** Characters no remote path or SSH field may have: ASCII control characters (0x00-0x1f, 0x7f). */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Characters cmd.exe interprets even in a quoted program path (matching @earendil-works/pi-env).
 */
function hasCmdSpecialChar(value: string): boolean {
  return hasControlChar(value) || /[&<>()@^|%!"]/.test(value);
}

/**
 * POSIX detection matching @earendil-works/pi-env, with hostname appended as the final line.
 */
const POSIX_PROBE = `sh -c 'echo PI-ENV-PROBE; uname -s; uname -m; uname -o 2>/dev/null || echo -; printf "%s\\n" "$HOME" "\${TMPDIR:--}" "\${LD_PRELOAD:--}" "-"; uname -n 2>/dev/null || echo -'`;

const POSIX_HASH = `hash() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1; elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$1" | sed 's/.*= //'; else echo none; fi; }`;

export interface ProbedSshHostKey {
  readonly algorithm: string;
  readonly fingerprint: string;
  readonly publicKey: string;
}

export interface ManagedSshKeyPair {
  readonly keyAlgorithm: "ssh-ed25519";
  readonly publicKey: string;
  readonly publicKeyFingerprint: string;
  readonly privateKeyPem: string;
}

export interface ValidatedSshPrivateKey {
  readonly keyAlgorithm: string;
  readonly publicKey: string;
  readonly publicKeyFingerprint: string;
  readonly privateKeyPem: string;
}

export interface DetectedSshPlatform extends RemotePlatform {
  readonly hostname: string | null;
}

interface SshConnectOptions {
  readonly host: string;
  readonly port: number;
  readonly tunnel?: TunnelOptions;
}

export interface SshConnectionConfig extends SshConnectOptions {
  readonly username: string;
  readonly hostKeyFingerprint: string;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += HEX[byte >> 4]! + HEX[byte & 0x0f]!;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function wrapLines(text: string, width = 64): string {
  const lines: string[] = [];
  for (let i = 0; i < text.length; i += width) {
    lines.push(text.slice(i, i + width));
  }
  return lines.join("\n");
}

function encodeUtf16LeBase64(script: string): string {
  const bytes = new Uint8Array(script.length * 2);
  for (let i = 0; i < script.length; i++) {
    const code = script.charCodeAt(i);
    bytes[i * 2] = code & 0xff;
    bytes[i * 2 + 1] = code >> 8;
  }
  return bytesToBase64(bytes);
}

function powershellCommand(script: string): string {
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encodeUtf16LeBase64(script)}`;
}

const WINDOWS_PROBE = powershellCommand(
  "'PI-ENV-PROBE'; 'Windows'; [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString(); '-'; $HOME; '-'; '-'; if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { '-' }; [System.Net.Dns]::GetHostName()",
);

function buildSshString(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out.set(data, 4);
  return out;
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function normalizeHostKeyFingerprint(value: string): string {
  const bare = value
    .trim()
    .replace(/^SHA256:/i, "")
    .replace(/=+$/, "");
  return bare ? `SHA256:${bare}` : "";
}

export async function generateManagedEd25519Key(
  comment = "pi-env@pi.zhexin.org",
): Promise<ManagedSshKeyPair> {
  const keyPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;

  const [pkcs8Buffer, rawPublicBuffer] = await Promise.all([
    crypto.subtle.exportKey("pkcs8", keyPair.privateKey),
    crypto.subtle.exportKey("raw", keyPair.publicKey),
  ]);

  const pkcs8Base64 = bytesToBase64(new Uint8Array(pkcs8Buffer));
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${wrapLines(pkcs8Base64, 64)}\n-----END PRIVATE KEY-----\n`;

  const rawPublic = new Uint8Array(rawPublicBuffer);
  const algoBytes = new TextEncoder().encode("ssh-ed25519");
  const publicKeyBlob = concatBytes(buildSshString(algoBytes), buildSshString(rawPublic));
  const publicKey = `ssh-ed25519 ${bytesToBase64(publicKeyBlob)} ${comment}`;
  const publicKeyFingerprint = `SHA256:${await fingerprintOf(publicKeyBlob)}`;

  // Ensure the generated PKCS#8 PEM round-trips through undershell's parser.
  await parsePrivateKey(privateKeyPem);

  return {
    keyAlgorithm: "ssh-ed25519",
    publicKey,
    publicKeyFingerprint,
    privateKeyPem,
  };
}

export async function validateImportedPrivateKey(
  rawInput: string,
): Promise<ValidatedSshPrivateKey> {
  const normalized = rawInput.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    throw new Error("请粘贴 SSH 私钥内容。");
  }
  if (/ENCRYPTED PRIVATE KEY|Proc-Type:\s*4,\s*ENCRYPTED/i.test(normalized)) {
    throw new Error("不支持带口令保护的私钥。请提供无口令专用部署密钥，或改用平台生成密钥。");
  }

  let parsed;
  try {
    parsed = await parsePrivateKey(`${normalized}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/passphrase|encrypted|bcrypt|cipher/i.test(message)) {
      throw new Error("不支持带口令保护的私钥。请提供无口令专用部署密钥，或改用平台生成密钥。");
    }
    throw new Error(
      `无法解析 SSH 私钥：${message}。请提供无口令的 OpenSSH、PKCS#1、SEC1 或 PKCS#8 格式私钥（支持 Ed25519、RSA、ECDSA）。`,
    );
  }

  const publicKey = `${parsed.type} ${bytesToBase64(parsed.publicKeyBlob)}`;
  const publicKeyFingerprint = `SHA256:${await fingerprintOf(parsed.publicKeyBlob)}`;

  return {
    keyAlgorithm: parsed.type,
    publicKey,
    publicKeyFingerprint,
    privateKeyPem: `${normalized}\n`,
  };
}

export function formatSshError(error: unknown): string {
  if (error instanceof AuthenticationError) {
    const methods =
      error.methods.length > 0 ? `（服务端允许的方式：${error.methods.join(", ")}）` : "";
    return `SSH 公钥认证未通过，请确认公钥已添加到目标机器的 authorized_keys 且权限正确${methods}。`;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/host key.*not the .* expected/i.test(message)) {
    return `远端主机指纹不匹配：${message}。如果服务器已重装或更换了主机密钥，请手动重新探测并更新主机指纹。`;
  }
  if (message.includes("Cloudflare Access wants")) {
    return "Cloudflare Access 拒绝连接，请检查 Client ID、Client Secret 和 Service Auth 策略。";
  }
  if (/Cloudflare's own IP ranges|behind Cloudflare/i.test(message)) {
    return `无法直接连接该地址：Cloudflare Worker 不能向 Cloudflare 代理的 IP 段发起 TCP 连接（${message}）。`;
  }
  if (/no answer within|took longer than/i.test(message)) {
    return `SSH 连接超时，请检查主机地址、端口和防火墙设置（${message}）。`;
  }
  return message || "SSH 连接失败。";
}

export async function probeSshHostKey({
  host,
  port,
  tunnel,
}: SshConnectOptions): Promise<ProbedSshHostKey> {
  const socket = await (
    tunnel ? openTunnel(tunnel) : openSocket(host, port, PROBE_TIMEOUT_MS)
  ).catch((error: unknown) => {
    throw new Error(formatSshError(error), { cause: error });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { hostKey: key } = await Promise.race([
      readHostKey(socket),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void socket.close?.().catch(() => undefined);
          reject(new Error(`读取主机指纹超时（${PROBE_TIMEOUT_MS} ms）`));
        }, PROBE_TIMEOUT_MS);
      }),
    ]);
    return {
      algorithm: key.algorithm,
      fingerprint: normalizeHostKeyFingerprint(key.fingerprint),
      publicKey: key.publicKey,
    };
  } catch (error) {
    throw new Error(formatSshError(error), { cause: error });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    await socket.close?.().catch(() => undefined);
  }
}

function combineAbortSignals(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("SSH command timed out")), timeoutMs);
  const onParentAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) {
      clearTimeout(timer);
      controller.abort(parent.reason);
    } else {
      parent.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

async function execChecked(
  client: SshClient,
  command: string,
  signal?: AbortSignal,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<string> {
  const combined = combineAbortSignals(signal, timeoutMs);
  try {
    const result = await client.exec(command, { signal: combined.signal });
    if (result.exitStatus !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim();
      throw new Error(
        `SSH command failed with exit code ${result.exitStatus ?? "unknown"}${detail ? `: ${detail}` : ""}`,
      );
    }
    return result.stdout;
  } finally {
    combined.cleanup();
  }
}

function normalizeArch(machine: string): "x64" | "arm64" {
  const lower = machine.trim().toLowerCase();
  if (lower === "x86_64" || lower === "amd64" || lower === "x64") return "x64";
  if (lower === "aarch64" || lower === "arm64") return "arm64";
  throw new Error(`不支持的远端 CPU 架构：${machine}`);
}

interface ParsedProbe {
  readonly system: string;
  readonly machine: string;
  readonly os: string;
  readonly home: string;
  readonly tmpdir: string;
  readonly preload: string;
  readonly dataHome: string;
  readonly hostname: string;
}

function parseProbe(host: string, output: string): ParsedProbe {
  // Login shells may print a banner before PI-ENV-PROBE.
  const lines = output.split(/\r?\n/);
  const start = lines.indexOf("PI-ENV-PROBE");
  if (start === -1) {
    throw new Error(`无法识别远端主机 ${host} 的系统探测输出：${output.trim()}`);
  }
  const [
    system = "",
    machine = "",
    os = "",
    home = "",
    tmpdir = "-",
    preload = "-",
    dataHome = "-",
    hostname = "-",
  ] = lines.slice(start + 1);
  return {
    system: system.trim(),
    machine: machine.trim(),
    os: os.trim(),
    home: home.trim(),
    tmpdir: tmpdir.trim(),
    preload: preload.trim(),
    dataHome: dataHome.trim(),
    hostname: hostname.trim(),
  };
}

function dataHomeOf(probe: ParsedProbe): { readonly dataHome?: string } {
  const { dataHome } = probe;
  return dataHome !== "-" && win32.isAbsolute(dataHome) && !hasCmdSpecialChar(dataHome)
    ? { dataHome }
    : {};
}

function homeOf(host: string, probe: ParsedProbe, paths: typeof posix | typeof win32): string {
  const { home } = probe;
  if (!paths.isAbsolute(home) || hasControlChar(home)) {
    throw new Error(`远端主机 ${host} 返回了无效的主目录路径：${JSON.stringify(home)}`);
  }
  return home;
}

function hostnameOf(probe: ParsedProbe): string | null {
  const { hostname } = probe;
  if (!hostname || hostname === "-" || hasControlChar(hostname)) return null;
  return hostname;
}

function termuxWarnings(probe: ParsedProbe): string[] {
  const warnings: string[] = [];
  if (probe.tmpdir === "-") {
    warnings.push("TMPDIR is not set; Termux's sshd normally sets it to $PREFIX/tmp.");
  }
  if (!probe.preload.includes("termux-exec")) {
    warnings.push(
      "termux-exec is not loaded (LD_PRELOAD); scripts with #!/usr/bin/env shebangs will fail.",
    );
  }
  warnings.push(
    "Android may suspend Termux; run termux-wake-lock on the device to keep the connection alive.",
  );
  return warnings;
}

/**
 * Detect remote OS, architecture, home directory, and default shell over an established SSH client.
 * Mirrors @earendil-works/pi-env's detectPlatform().
 */
export async function detectSshPlatform(
  client: SshClient,
  hostLabel: string,
  signal?: AbortSignal,
): Promise<DetectedSshPlatform> {
  let probe: ParsedProbe;
  try {
    probe = parseProbe(hostLabel, await execChecked(client, POSIX_PROBE, signal));
  } catch (error) {
    if (signal?.aborted) throw error;
    probe = parseProbe(hostLabel, await execChecked(client, WINDOWS_PROBE, signal));
  }

  // Git Bash as Windows' default SSH shell: ask PowerShell for Windows' own arch and home spelling.
  if (/^(MINGW|MSYS|CYGWIN)/.test(probe.system)) {
    probe = parseProbe(hostLabel, await execChecked(client, WINDOWS_PROBE, signal));
  }

  const arch = normalizeArch(probe.machine);
  const { system, os } = probe;
  const hostname = hostnameOf(probe);

  if (system === "Windows") {
    const home = homeOf(hostLabel, probe, win32);
    // cmd.exe expands %OS%; PowerShell prints it as is.
    const shell = (await execChecked(client, "echo %OS%", signal)).includes("Windows_NT")
      ? "cmd"
      : "powershell";
    return {
      platform: "windows",
      arch,
      home,
      ...dataHomeOf(probe),
      shell,
      warnings: [],
      hostname,
    };
  }
  if (system === "Darwin") {
    return {
      platform: "darwin",
      arch,
      home: homeOf(hostLabel, probe, posix),
      warnings: [],
      hostname,
    };
  }
  if (system === "Linux") {
    const android = os === "Android";
    return {
      platform: android ? "android" : "linux",
      arch,
      home: homeOf(hostLabel, probe, posix),
      warnings: android ? termuxWarnings(probe) : [],
      hostname,
    };
  }
  throw new Error(`不支持的远端操作系统：${system}`);
}

export function remotePlatformToHostOsArch(remote: RemotePlatform): {
  readonly os: string;
  readonly arch: string;
} {
  return {
    os: remote.platform === "darwin" ? "macos" : remote.platform,
    arch: remote.arch === "x64" ? "x86_64" : "aarch64",
  };
}

function quotePosix(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function quotePowerShell(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

function daemonPath(remote: RemotePlatform, sha256: string): string {
  const name = `pi-env-${sha256.slice(0, 32)}`;
  return remote.platform === "windows"
    ? win32.join(remoteToolsDir(remote), `${name}.exe`)
    : posix.join(remoteToolsDir(remote), name);
}

async function checkDaemonOverSsh(
  client: SshClient,
  remote: RemotePlatform,
  file: string,
  sha256: string,
  signal?: AbortSignal,
): Promise<"present" | "missing" | "nohash"> {
  if (remote.platform === "windows") {
    const check = powershellCommand(
      `$f = ${quotePowerShell(file)}; if ((Test-Path -LiteralPath $f) -and ((Get-FileHash -Algorithm SHA256 -LiteralPath $f).Hash.ToLower() -eq '${sha256}')) { 'present' } else { 'missing' }`,
    );
    const out = await execChecked(client, check, signal);
    return out.trim().endsWith("present") ? "present" : "missing";
  }

  const check = `${POSIX_HASH}; f=${quotePosix(file)}; if [ -f "$f" ] && [ "$(hash "$f")" = ${sha256} ]; then echo present; elif [ "$(hash /dev/null)" = none ]; then echo nohash; else echo missing; fi`;
  const out = await execChecked(client, `sh -c ${quotePosix(check)}`, signal);
  const lastLine = out.trim().split("\n").at(-1);
  if (lastLine === "present" || lastLine === "nohash") return lastLine;
  return "missing";
}

async function loadDaemonBinary(
  assets: Fetcher,
  remote: RemotePlatform,
): Promise<Uint8Array<ArrayBuffer>> {
  const filename = remote.platform === "windows" ? "pi-env.exe" : "pi-env";
  const path = `/downloads/pi-env/pi-env-${remote.platform}-${remote.arch}/${filename}`;
  const response = await assets.fetch(`http://localhost${path}`);
  if (!response.ok) {
    throw new Error(`找不到适用于 ${remote.platform}-${remote.arch} 的 pi-env 二进制文件。`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

async function streamUploadCommand(
  client: SshClient,
  command: string,
  feedStdin: (writer: WritableStreamDefaultWriter<Uint8Array>) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const combined = combineAbortSignals(signal, UPLOAD_TIMEOUT_MS);
  const session = await client.spawn(command);
  const onAbort = () => {
    void session
      .signal("KILL")
      .finally(() => session.close())
      .catch(() => undefined);
  };
  combined.signal.addEventListener("abort", onAbort, { once: true });

  const drainText = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    const decoder = new TextDecoder();
    let out = "";
    let kept = 0;
    const cap = 64 * 1024;
    for await (const chunk of stream) {
      const room = cap - kept;
      if (room > 0) {
        out += decoder.decode(chunk.subarray(0, room), { stream: true });
        kept += Math.min(room, chunk.length);
      }
    }
    out += decoder.decode();
    return out;
  };

  try {
    const writer = session.stdin.getWriter();
    const feeding = (async () => {
      try {
        await feedStdin(writer);
      } finally {
        await writer.close().catch(() => undefined);
      }
    })();

    const [, stderr] = await Promise.all([
      drainText(session.stdout),
      drainText(session.stderr),
      feeding,
    ]);
    const exit = await session.exit;
    combined.signal.throwIfAborted();
    if (exit.code !== 0) {
      throw new Error(
        `部署 pi-env 失败（退出码 ${exit.code ?? "unknown"}）${stderr.trim() ? `：${stderr.trim()}` : ""}`,
      );
    }
  } finally {
    combined.signal.removeEventListener("abort", onAbort);
    combined.cleanup();
    await session.close().catch(() => undefined);
  }
}

export async function deployDaemonOverSsh(
  client: SshClient,
  hostLabel: string,
  remote: RemotePlatform,
  assets: Fetcher,
  signal?: AbortSignal,
): Promise<string> {
  const bytes = await loadDaemonBinary(assets, remote);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const sha256 = bytesToHex(new Uint8Array(digest));
  const file = daemonPath(remote, sha256);

  const state = await checkDaemonOverSsh(client, remote, file, sha256, signal);
  if (state === "present") return file;
  if (state === "nohash") {
    throw new Error(`远端主机 ${hostLabel} 缺少 sha256sum、shasum 或 openssl，无法校验 pi-env。`);
  }

  if (remote.platform === "windows") {
    const upload = powershellCommand(
      [
        "$ErrorActionPreference = 'Stop'",
        `$f = ${quotePowerShell(file)}`,
        "$d = Split-Path -Parent $f",
        "New-Item -ItemType Directory -Force -Path $d | Out-Null",
        "$t = Join-Path $d ('.pi-env-' + [guid]::NewGuid().ToString() + '.tmp')",
        "$text = New-Object System.Text.StringBuilder",
        "foreach ($line in $input) { if ($line -eq 'PI-ENV-END') { break }; [void]$text.Append($line) }",
        "$bytes = [Convert]::FromBase64String($text.ToString())",
        "$out = [IO.File]::Open($t, 'CreateNew', 'Write', 'None'); $out.Write($bytes, 0, $bytes.Length); $out.Close()",
        `if ((Get-FileHash -Algorithm SHA256 -LiteralPath $t).Hash.ToLower() -ne '${sha256}') { Remove-Item -LiteralPath $t; throw 'pi-env upload is corrupt' }`,
        "for ($i = 0; ; $i++) { try { Move-Item -Force -LiteralPath $t -Destination $f; break } catch { if ($i -ge 20) { throw }; Start-Sleep -Milliseconds 250 } }",
        "Get-ChildItem -LiteralPath $d -Filter 'pi-env-*.exe' | Where-Object { $_.FullName -ne $f } | ForEach-Object { Remove-Item -LiteralPath $_.FullName -ErrorAction SilentlyContinue }",
        "'deployed'",
      ].join("; "),
    );
    const encoder = new TextEncoder();
    await streamUploadCommand(
      client,
      upload,
      async (writer) => {
        for (let offset = 0; offset < bytes.length; offset += WINDOWS_UPLOAD_CHUNK_BYTES) {
          signal?.throwIfAborted();
          const slice = bytes.subarray(offset, offset + WINDOWS_UPLOAD_CHUNK_BYTES);
          const b64 = bytesToBase64(slice);
          await writer.write(encoder.encode(`${wrapLines(b64, 76)}\n`));
        }
        await writer.write(encoder.encode("PI-ENV-END\n"));
      },
      signal,
    );
    return file;
  }

  const upload = [
    "set -e",
    POSIX_HASH,
    `f=${quotePosix(file)}`,
    'd=$(dirname "$f")',
    'mkdir -p "$d"',
    'chmod 700 "$d"',
    't=$(mktemp "$d/.pi-env.XXXXXX")',
    'cat > "$t"',
    `if [ "$(hash "$t")" != ${sha256} ]; then rm -f "$t"; echo "pi-env upload is corrupt" >&2; exit 1; fi`,
    'chmod 700 "$t"',
    'mv -f "$t" "$f"',
    'for old in "$d"/pi-env-*; do [ "$old" = "$f" ] || rm -f "$old"; done',
    "echo deployed",
  ].join("\n");

  await streamUploadCommand(
    client,
    `sh -c ${quotePosix(upload)}`,
    async (writer) => {
      for (let offset = 0; offset < bytes.length; offset += POSIX_UPLOAD_CHUNK_BYTES) {
        signal?.throwIfAborted();
        await writer.write(bytes.subarray(offset, offset + POSIX_UPLOAD_CHUNK_BYTES));
      }
    },
    signal,
  );
  return file;
}

function buildDaemonLaunchCommand(remote: RemotePlatform, file: string): string {
  if (remote.platform === "windows") {
    if (remote.shell === "powershell") return `& ${quotePowerShell(file)}`;
    if (hasCmdSpecialChar(file)) {
      throw new Error(`cmd.exe 无法启动路径包含特殊字符的 pi-env：${JSON.stringify(file)}`);
    }
    return file.includes(" ") ? `"${file}"` : file;
  }
  return quotePosix(file);
}

export async function testSshConnection(
  config: SshConnectionConfig,
  privateKey: string,
  signal?: AbortSignal,
): Promise<DetectedSshPlatform> {
  let client: SshClient | undefined;
  const onAbort = () => {
    void client?.close().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    client = await connect({
      ...config,
      auth: { kind: "privateKey", privateKey },
      timeoutMs: CONNECT_TIMEOUT_MS,
    });
    return await detectSshPlatform(client, config.host, signal);
  } catch (error) {
    throw new Error(formatSshError(error), { cause: error });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await client?.close().catch(() => undefined);
  }
}

export interface OpenSshPiEnvTransportOptions {
  readonly config: SshConnectionConfig;
  readonly privateKey: string;
  readonly assets: Fetcher;
  readonly cachedRemote?: DetectedSshPlatform;
  readonly token: string;
  readonly events: TransportEvents;
  readonly signal: AbortSignal;
  readonly onPlatformDetected?: (remote: DetectedSshPlatform) => void;
}

export async function openSshPiEnvTransport(
  options: OpenSshPiEnvTransportOptions,
): Promise<Transport> {
  const { config, privateKey, assets, token, events, signal, onPlatformDetected } = options;
  if (!/^[a-f0-9]{32}$/.test(token)) {
    throw new Error("Invalid pi-env channel token");
  }
  signal.throwIfAborted();

  let client: SshClient | undefined;
  const onStartAbort = () => {
    void client?.close().catch(() => undefined);
  };
  signal.addEventListener("abort", onStartAbort, { once: true });

  let session;
  try {
    client = await connect({
      ...config,
      auth: { kind: "privateKey", privateKey },
      timeoutMs: CONNECT_TIMEOUT_MS,
      keepalive: {
        intervalMs: KEEPALIVE_INTERVAL_MS,
        maxMissed: KEEPALIVE_MAX_MISSED,
      },
    });
    signal.throwIfAborted();

    let remote = options.cachedRemote;
    if (remote === undefined) {
      remote = await detectSshPlatform(client, config.host, signal);
      for (const warning of remote.warnings) {
        events.log(`${warning}\n`);
      }
      onPlatformDetected?.(remote);
    }

    const daemonFile = await deployDaemonOverSsh(client, config.host, remote, assets, signal);
    signal.throwIfAborted();

    const launch = `${buildDaemonLaunchCommand(remote, daemonFile)} serve --token ${token}`;
    session = await client.spawn(launch);
  } catch (error) {
    await client?.close().catch(() => undefined);
    throw new Error(formatSshError(error), { cause: error });
  } finally {
    signal.removeEventListener("abort", onStartAbort);
  }

  const activeClient = client;
  const activeSession = session;
  const writer = activeSession.stdin.getWriter();

  let ended = false;
  const finish = (reason: string) => {
    if (ended) return;
    ended = true;
    events.end(reason);
  };
  const fail = (error: unknown) => {
    finish(error instanceof Error ? error.message : "SSH pi-env channel failed");
  };

  const pumpStdout = async () => {
    for await (const chunk of activeSession.stdout) {
      if (!ended) events.data(chunk);
    }
  };
  const pumpStderr = async () => {
    const decoder = new TextDecoder();
    for await (const chunk of activeSession.stderr) {
      if (!ended) events.log(decoder.decode(chunk, { stream: true }));
    }
    const rest = decoder.decode();
    if (!ended && rest) events.log(rest);
  };

  const drained = Promise.all([pumpStdout(), pumpStderr()]).then(
    async () => {
      const exit = await activeSession.exit.catch(() => null);
      const suffix = exit?.code !== null && exit?.code !== undefined ? ` (exit ${exit.code})` : "";
      finish(`SSH pi-env session closed${suffix}`);
      await activeClient.close().catch(() => undefined);
    },
    async (error) => {
      fail(error);
      await activeClient.close().catch(() => undefined);
    },
  );

  void activeClient.ended.then(
    () => finish("SSH connection closed"),
    (error) => fail(error),
  );

  return {
    write(data) {
      if (!ended) {
        void writer.write(data).catch(fail);
      }
    },
    async close() {
      ended = true;
      await Promise.allSettled([
        writer.close(),
        activeSession.close(),
        activeClient.close(),
        drained,
      ]);
    },
  };
}
