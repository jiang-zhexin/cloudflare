import { posix, win32 } from "node:path";

import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineTool, type JsonObject, type ToolExecutionResult } from "@earendil-works/pi-durable";
import type { BinaryReader, ExecutionEnv } from "@earendil-works/pi-durable/env";
import { int, obj, opt, str } from "@earendil-works/pi-schema";

import { withToolPrompt } from "@/server/agent/system-prompt.ts";
import type { ResolvedConversationEnv } from "@/server/env/client.ts";
import {
  buildSharedFileStoredName,
  buildSharedFileUrl,
  bytesToHex,
  mimeTypeForFilename,
  sanitizeShareFilename,
  SHARE_DIR_SEGMENTS,
  SHARE_HASH_HEX_LENGTH,
} from "@/server/media/core.ts";
import type { BuiltinToolExposure } from "@/shared/builtin-tools.ts";

import { callersForExposure } from "./shared.ts";

export interface ShareFileToolDeps {
  readonly exposure: BuiltinToolExposure;
  readonly getProjectId: () => string | undefined;
  readonly mediaKey: CryptoKey;
  readonly getEnvMeta: (env: ExecutionEnv) => ResolvedConversationEnv | undefined;
}

const SHARE_CHUNK_BYTES = 512 * 1024;
const SHA256_OUTPUT_RE = /^([0-9a-f]{64})(?:\s|$)/i;
const POWERSHELL_PROGRAMS = ["pwsh", "powershell"] as const;
const POWERSHELL_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
] as const;

async function runArgvCommand(
  env: ExecutionEnv,
  argv: readonly string[],
  extraEnv: Record<string, string> | undefined,
  context: Context,
): Promise<{ readonly ok: boolean; readonly stdout: string }> {
  let stdout = "";
  const result = await env.exec(
    argv,
    {
      inheritEnv: true,
      ...(extraEnv === undefined ? {} : { env: extraEnv }),
      onOutput: (chunk, _ctx, info) => {
        if (info.stream === "stdout" && stdout.length < 4096) {
          stdout += chunk;
        }
      },
    },
    context,
  );
  return { ok: result.ok && result.value.exitCode === 0, stdout };
}

async function computeLocalSha256Prefix(
  env: ExecutionEnv,
  srcPath: string,
  os: string,
  context: Context,
): Promise<string | null> {
  const candidates: readonly {
    readonly argv: readonly string[];
    readonly extraEnv?: Record<string, string>;
  }[] =
    os === "windows"
      ? POWERSHELL_PROGRAMS.map((program) => ({
          argv: [
            program,
            ...POWERSHELL_ARGS,
            "(Get-FileHash -Algorithm SHA256 -LiteralPath $env:PI_SHARE_SRC).Hash.ToLowerInvariant()",
          ],
          extraEnv: { PI_SHARE_SRC: srcPath },
        }))
      : os === "darwin"
        ? [{ argv: ["shasum", "-a", "256", "--", srcPath] }, { argv: ["sha256sum", "--", srcPath] }]
        : [
            { argv: ["sha256sum", "--", srcPath] },
            { argv: ["shasum", "-a", "256", "--", srcPath] },
          ];

  for (const candidate of candidates) {
    const res = await runArgvCommand(env, candidate.argv, candidate.extraEnv, context);
    if (!res.ok) continue;
    const match = SHA256_OUTPUT_RE.exec(res.stdout.trim());
    if (match?.[1] !== undefined) {
      return match[1].slice(0, SHARE_HASH_HEX_LENGTH).toLowerCase();
    }
  }
  return null;
}

async function computeStreamingSha256Prefix(
  reader: BinaryReader,
  context: Context,
): Promise<string> {
  const WorkerDigestStream = (crypto as Crypto & { readonly DigestStream: typeof DigestStream })
    .DigestStream;
  const digestStream = new WorkerDigestStream("SHA-256");
  const writer = digestStream.getWriter();
  let offset = 0;
  try {
    while (true) {
      const read = await reader.read(offset, SHARE_CHUNK_BYTES, context);
      if (!read.ok) {
        throw new Error(read.error.message || "Failed to read file while hashing.");
      }
      if (read.value.byteLength === 0) break;
      await writer.write(read.value);
      offset += read.value.byteLength;
    }
    await writer.close();
  } catch (error) {
    await writer.abort(error).catch(() => undefined);
    throw error;
  }
  const digest = new Uint8Array(await digestStream.digest);
  return bytesToHex(digest, SHARE_HASH_HEX_LENGTH / 2);
}

async function copyFileLocally(
  env: ExecutionEnv,
  srcPath: string,
  dstPath: string,
  os: string,
  context: Context,
): Promise<boolean> {
  const candidates: readonly {
    readonly argv: readonly string[];
    readonly extraEnv?: Record<string, string>;
  }[] =
    os === "windows"
      ? POWERSHELL_PROGRAMS.map((program) => ({
          argv: [
            program,
            ...POWERSHELL_ARGS,
            "Copy-Item -LiteralPath $env:PI_SHARE_SRC -Destination $env:PI_SHARE_DST -Force",
          ],
          extraEnv: { PI_SHARE_SRC: srcPath, PI_SHARE_DST: dstPath },
        }))
      : os === "darwin"
        ? [{ argv: ["cp", "-c", "--", srcPath, dstPath] }, { argv: ["cp", "--", srcPath, dstPath] }]
        : [
            { argv: ["cp", "--reflink=auto", "--", srcPath, dstPath] },
            { argv: ["cp", "--", srcPath, dstPath] },
          ];

  for (const candidate of candidates) {
    const res = await runArgvCommand(env, candidate.argv, candidate.extraEnv, context);
    if (res.ok) return true;
  }
  return false;
}

async function copyFileStreaming(
  env: ExecutionEnv,
  reader: BinaryReader,
  dstPath: string,
  context: Context,
): Promise<void> {
  const created = await env.writeFile(dstPath, new Uint8Array(0), context);
  if (!created.ok) {
    throw new Error(created.error.message || "Failed to create shared file.");
  }
  let offset = 0;
  while (true) {
    const read = await reader.read(offset, SHARE_CHUNK_BYTES, context);
    if (!read.ok) {
      throw new Error(read.error.message || "Failed to read source file while copying.");
    }
    if (read.value.byteLength === 0) break;
    const appended = await env.appendFile(dstPath, read.value, context);
    if (!appended.ok) {
      throw new Error(appended.error.message || "Failed to write shared file.");
    }
    offset += read.value.byteLength;
  }
}

function sameEnvPath(a: string, b: string, isWindows: boolean): boolean {
  if (isWindows) {
    return (
      win32.normalize(a).replace(/\//g, "\\").toLowerCase() ===
      win32.normalize(b).replace(/\//g, "\\").toLowerCase()
    );
  }
  return posix.normalize(a) === posix.normalize(b);
}

const shareFileParameters = obj(
  {
    path: str({
      description:
        "Path to a regular file in the execution environment (relative to cwd or absolute). Directories and special files are not allowed.",
    }),
    filename: opt(
      str({
        description:
          "Optional filename for the shared URL and download name (defaults to the source file's basename).",
      }),
    ),
  },
  { open: true },
);

const shareFileOutputSchema = obj({
  url: str(),
  sharePath: str(),
  filename: str(),
  mimeType: str(),
  bytes: int(),
  hash: str(),
});

export function createShareFileTool(deps: ShareFileToolDeps) {
  return withToolPrompt(
    defineTool({
      name: "share_file",
      description:
        "Copy a regular file from the execution environment into ~/.pi/share/<hash>-<filename> and return a shareable HTTPS URL. Use the returned URL in Markdown (![description](url) for images, [filename](url) for downloads) or pass it to MCP tools.",
      parameters: shareFileParameters,
      structuredOutputSchema: shareFileOutputSchema,
      callers: callersForExposure(deps.exposure),
      execute: async (args, api, context): Promise<ToolExecutionResult> => {
        const projectId = deps.getProjectId();
        if (!projectId) {
          return {
            output: [{ type: "text", text: "Project is not initialized." }],
            isError: true,
          };
        }

        const env = api.env;
        if (env === undefined) {
          return {
            output: [{ type: "text", text: "No execution environment is available." }],
            isError: true,
          };
        }
        const meta = deps.getEnvMeta(env);
        if (meta === undefined) {
          return {
            output: [{ type: "text", text: "Execution environment metadata is unavailable." }],
            isError: true,
          };
        }

        const opened = await env.openBinaryReader(args.path, undefined, context);
        if (!opened.ok) {
          return {
            output: [
              {
                type: "text",
                text: `Cannot share "${args.path}": ${opened.error.message}`,
              },
            ],
            isError: true,
          };
        }

        const reader = opened.value;
        try {
          const infoRes = await reader.info(context);
          if (!infoRes.ok) {
            return {
              output: [{ type: "text", text: `Failed to stat file: ${infoRes.error.message}` }],
              isError: true,
            };
          }
          const info = infoRes.value;
          if (info.kind !== "file") {
            return {
              output: [{ type: "text", text: `Only regular files can be shared: ${args.path}` }],
              isError: true,
            };
          }

          const filename = sanitizeShareFilename(args.filename ?? info.name);
          if (filename === undefined) {
            return {
              output: [{ type: "text", text: "Invalid filename." }],
              isError: true,
            };
          }
          const mimeType = mimeTypeForFilename(filename);

          const canonicalRes = await env.canonicalPath(args.path, context);
          const absRes = canonicalRes.ok
            ? canonicalRes
            : await env.absolutePath(args.path, context);
          if (!absRes.ok) {
            return {
              output: [
                { type: "text", text: `Failed to resolve file path: ${absRes.error.message}` },
              ],
              isError: true,
            };
          }
          const srcPath = absRes.value;

          const isWindows = meta.remoteInfo.os === "windows" || meta.remoteInfo.separator === "\\";
          const pathApi = isWindows ? win32 : posix;

          const hash =
            (await computeLocalSha256Prefix(env, srcPath, meta.remoteInfo.os, context)) ??
            (await computeStreamingSha256Prefix(reader, context));

          const shareDir = pathApi.join(meta.remoteInfo.home, ...SHARE_DIR_SEGMENTS);
          const storedName = buildSharedFileStoredName(hash, filename);
          const sharePath = pathApi.join(shareDir, storedName);

          const alreadyAtDest = sameEnvPath(srcPath, sharePath, isWindows);
          let needsCopy = !alreadyAtDest;
          if (needsCopy) {
            const existing = await env.fileInfo(sharePath, context);
            if (
              existing.ok &&
              existing.value.kind === "file" &&
              existing.value.size === info.size
            ) {
              needsCopy = false;
            }
          }

          if (needsCopy) {
            const createdDir = await env.createDir(shareDir, { recursive: true }, context);
            if (!createdDir.ok) {
              return {
                output: [
                  {
                    type: "text",
                    text: `Failed to create share directory: ${createdDir.error.message}`,
                  },
                ],
                isError: true,
              };
            }

            const tmpPath = pathApi.join(
              shareDir,
              `.tmp-${hash}-${crypto.randomUUID().slice(0, 8)}`,
            );
            try {
              const copiedLocally = await copyFileLocally(
                env,
                srcPath,
                tmpPath,
                meta.remoteInfo.os,
                context,
              );
              if (!copiedLocally) {
                await copyFileStreaming(env, reader, tmpPath, context);
              }
              const renamed = await env.renameFile(tmpPath, sharePath, context);
              if (!renamed.ok) {
                throw new Error(renamed.error.message || "Failed to finalize shared file.");
              }
            } catch (error) {
              await env.remove(tmpPath, { force: true }, context).catch(() => undefined);
              return {
                output: [
                  {
                    type: "text",
                    text: `Failed to copy file to ~/.pi/share: ${error instanceof Error ? error.message : String(error)}`,
                  },
                ],
                isError: true,
              };
            }
          }

          const url = await buildSharedFileUrl({
            projectId,
            grantId: meta.grantId,
            hash,
            filename,
            mediaKey: deps.mediaKey,
          });

          const structured: JsonObject = {
            url,
            sharePath,
            filename,
            mimeType,
            bytes: info.size,
            hash,
          };

          const details: JsonValue = {
            filename,
            mimeType,
            bytes: info.size,
            hash,
            sharePath,
          };

          return {
            output: [{ type: "text", text: url }],
            structuredOutput: structured,
            details,
          };
        } finally {
          await reader.close(context).catch(() => undefined);
        }
      },
    }),
    {
      snippet: "Copy a file into ~/.pi/share and return a shareable HTTPS URL",
      guidelines: ({ exposure, declaredNames }) => {
        const callExpr = exposure === "direct" ? "share_file" : "tools.share_file(...) in codemode";
        const rules = [
          `Use ${callExpr} to publish images or files from the workspace as HTTPS URLs for Markdown (![description](url) for images, [filename](url) for downloads) or MCP tools.`,
        ];
        if (declaredNames.has("codemode")) {
          const afterInspect =
            exposure === "direct"
              ? "call share_file on its saved path"
              : "call tools.share_file({ path }) on its saved path";
          rules.push(
            `In codemode, image(block) is for your own visual inspection (and saves the image to /tmp) and is NOT shown to the user. After inspecting an image, ${afterInspect} to obtain a shareable HTTPS URL and embed it in your Markdown response (![description](url)).`,
          );
        }
        return rules;
      },
    },
  );
}
