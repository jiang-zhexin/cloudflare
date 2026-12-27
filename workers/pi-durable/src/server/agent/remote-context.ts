import { posix, win32 } from "node:path";

import type { Context } from "@earendil-works/chord/context";
import { defineDoc } from "@earendil-works/pi-durable";
import {
  getOrThrow,
  type ExecutionEnv,
  type FileError,
  type FileInfo,
  type Result,
} from "@earendil-works/pi-durable/env";
import type { RemoteInfo } from "@earendil-works/pi-env";
import { parse as parseYaml } from "yaml";

export type RemoteContextFile = {
  readonly path: string;
  readonly content: string;
};

export type RemoteSkill = {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
};

export type EnvPromptContext = {
  readonly envId: string;
  readonly cwd: string;
  readonly contextFiles: RemoteContextFile[];
  readonly skills: RemoteSkill[];
};

// Context belongs to one location; a fork discovers its own instructions and skills.
export const EnvPromptDoc = defineDoc<{ snapshot?: EnvPromptContext }>({
  kind: "app.env-prompt",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => false,
});

// Pi Roam: apps/roam/plugins/prompt/{project-context,skills-found}.ts.
const INSTRUCTION_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD"];
// Apply the prompt loader's existing per-file budget to all automatic remote discovery reads.
const MAX_DISCOVERY_FILE_BYTES = 256 * 1024;
const SKILL_READ_CONCURRENCY = 8;

// Missing or inaccessible files are optional. Never cache a partial discovery after a disconnect.
function present<T>(result: Result<T, FileError>): T | undefined {
  if (result.ok) return result.value;
  switch (result.error.code) {
    case "not_found":
    case "not_directory":
    case "permission_denied":
    case "is_directory":
      return undefined;
    default:
      throw result.error;
  }
}

interface Location {
  readonly env: ExecutionEnv;
  readonly context: Context;
  readonly paths: typeof posix;
  readonly config: string;
  readonly ancestors: readonly string[]; // Working directory first, filesystem root last.
}

function pathKey(paths: typeof posix, path: string): string {
  return paths === win32 ? paths.normalize(path).toLowerCase() : path;
}

export async function readDiscoveryFile(
  { env, context }: Pick<Location, "env" | "context">,
  path: string,
): Promise<string | undefined> {
  // Open a regular file only, including through links. The binary reader won't block on a FIFO.
  const opened = await env.openBinaryReader(path, undefined, context);
  if (!opened.ok && opened.error.code === "invalid") return undefined;
  const reader = present(opened);
  if (!reader) return undefined;
  try {
    const info = getOrThrow(await reader.info(context));
    if (info.size > MAX_DISCOVERY_FILE_BYTES) return undefined;
    const bytes = getOrThrow(await reader.read(0, info.size, context));
    return new TextDecoder().decode(bytes);
  } finally {
    await reader.close(context);
  }
}

async function loadInstructions(at: Location): Promise<RemoteContextFile[]> {
  const { env, paths, context, config, ancestors } = at;
  const folders = [config, ...ancestors.toReversed()];
  const real = await Promise.all(folders.map((dir) => env.canonicalPath(dir, context)));
  const seen = new Set<string>();
  const files = await Promise.all(
    folders.map(async (folder, i) => {
      const canonical = present(real[i]!);
      if (canonical === undefined) return;
      const key = pathKey(paths, canonical);
      if (seen.has(key)) return;
      seen.add(key);
      for (const name of INSTRUCTION_NAMES) {
        const path = paths.join(folder, name);
        const content = await readDiscoveryFile(at, path);
        if (content !== undefined) return content === "" ? undefined : { path, content };
      }
    }),
  );
  return files.filter((file) => file !== undefined);
}

// Pi's own roots accept loose Markdown only at the top; .agents roots only below it.
interface SkillRoot {
  readonly path: string;
  readonly loose: "top" | "below";
}

async function skillRoots({
  env,
  paths,
  context,
  config,
  ancestors,
}: Location): Promise<SkillRoot[]> {
  const userAgents = getOrThrow(await env.absolutePath("~/.agents/skills", context));
  const git = await Promise.all(
    ancestors.map((dir) => env.fileInfo(paths.join(dir, ".git"), context)),
  );
  const roots: SkillRoot[] = [{ path: paths.join(ancestors[0]!, ".pi", "skills"), loose: "top" }];
  for (const [index, folder] of ancestors.entries()) {
    const path = paths.join(folder, ".agents", "skills");
    if (pathKey(paths, path) !== pathKey(paths, userAgents)) roots.push({ path, loose: "below" });
    // Both a .git directory and a worktree's .git file mark a repository boundary.
    if (present(git[index]!) !== undefined) break;
  }
  roots.push(
    { path: paths.join(config, "skills"), loose: "top" },
    { path: userAgents, loose: "below" },
  );
  return roots;
}

// fileInfo is lstat. Resolve links before deciding whether a SKILL.md or subfolder exists.
async function resolveEntry({ env, context }: Location, entry: FileInfo) {
  if (entry.kind !== "symlink") return { ...entry, real: undefined };
  const real = present(await env.canonicalPath(entry.path, context));
  const target = real === undefined ? undefined : present(await env.fileInfo(real, context));
  return { ...entry, kind: target?.kind, real };
}

async function skillFiles(
  at: Location,
  root: SkillRoot,
  folder: string,
  real: string,
  parents: readonly string[],
): Promise<string[]> {
  const { env, paths, context } = at;
  const listed = present(await env.listDir(folder, context));
  if (!listed) return [];
  const entries = await Promise.all(
    listed
      .filter(({ name }) => !name.startsWith(".") && name !== "node_modules")
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((entry) => resolveEntry(at, entry)),
  );
  const skill = entries.find((entry) => entry.name === "SKILL.md" && entry.kind === "file");
  if (skill) return [skill.path];

  const loose = root.loose === (folder === root.path ? "top" : "below");
  const branch = [...parents, pathKey(paths, real)];
  const found = await Promise.all(
    entries.map(async (entry) => {
      if (entry.kind === "directory") {
        if (entry.real !== undefined) {
          // Check this branch, not a shared visited set: parallel walks must not change which alias wins.
          const target = pathKey(paths, entry.real);
          const prefix = target.endsWith(paths.sep) ? target : target + paths.sep;
          if (branch.some((dir) => dir === target || dir.startsWith(prefix))) return [];
        }
        return skillFiles(at, root, entry.path, entry.real ?? paths.join(real, entry.name), branch);
      }
      return loose && entry.kind === "file" && entry.name.endsWith(".md") ? [entry.path] : [];
    }),
  );
  return found.flat();
}

function parseSkill(text: string, filePath: string, paths: typeof posix) {
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  if (!normalized.startsWith("---\n")) return;
  const end = normalized.indexOf("\n---", 3);
  if (end < 0 || (end + 4 < normalized.length && normalized[end + 4] !== "\n")) return;
  let fields: unknown;
  try {
    fields = parseYaml(normalized.slice(4, end), { schema: "failsafe" });
  } catch {
    return;
  }
  if (!fields || typeof fields !== "object" || !("description" in fields)) return;
  if (typeof fields.description !== "string" || !fields.description.trim()) return;
  const name = "name" in fields && typeof fields.name === "string" ? fields.name.trim() : "";
  const disabled = "disable-model-invocation" in fields && fields["disable-model-invocation"];
  return {
    name: name || paths.basename(paths.dirname(filePath)),
    description: fields.description.trim(),
    filePath,
    disabled: typeof disabled === "string" && disabled.toLowerCase() === "true",
  };
}

async function loadSkills(at: Location): Promise<RemoteSkill[]> {
  const roots = await skillRoots(at);
  const groups = await Promise.all(
    roots.map(async (root) => {
      const real = present(await at.env.canonicalPath(root.path, at.context));
      return real === undefined ? [] : skillFiles(at, root, root.path, real, []);
    }),
  );
  const files = groups.flat();
  const skills: RemoteSkill[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < files.length; i += SKILL_READ_CONCURRENCY) {
    const batch = await Promise.all(
      files.slice(i, i + SKILL_READ_CONCURRENCY).map(async (path) => {
        const text = await readDiscoveryFile(at, path);
        return text === undefined ? undefined : parseSkill(text, path, at.paths);
      }),
    );
    for (const skill of batch) {
      if (!skill || seen.has(skill.name)) continue;
      // A higher-priority mention-only skill still shadows an automatic one of the same name.
      seen.add(skill.name);
      const { disabled, ...offered } = skill;
      if (!disabled) skills.push(offered);
    }
  }
  return skills;
}

/** Discover a prompt snapshot on the conversation's machine, not on the server. */
export async function loadRemotePromptContext(
  env: ExecutionEnv,
  remoteInfo: RemoteInfo,
  context: Context,
): Promise<EnvPromptContext> {
  const paths = remoteInfo.separator === "\\" ? win32 : posix;
  // Agent files use the machine's home even when XDG_CONFIG_HOME is set (pi-env/docs/paths.md).
  const config = getOrThrow(await env.absolutePath("~/.config/pi", context));
  const cwd = getOrThrow(await env.absolutePath(".", context));
  const ancestors = [cwd];
  for (let dir = cwd; ;) {
    const parent = paths.dirname(dir);
    if (parent === dir) break;
    ancestors.push(parent);
    dir = parent;
  }
  const at = { env, context, paths, config, ancestors };
  const [contextFiles, skills] = await Promise.all([loadInstructions(at), loadSkills(at)]);
  context.abortSignal?.throwIfAborted();
  return { envId: env.id, cwd, contextFiles, skills };
}
