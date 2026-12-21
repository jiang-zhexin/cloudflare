import { posix, win32 } from "node:path";

import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv, FileInfo, FileListEntry } from "@earendil-works/pi-durable/env";
import type { RemoteInfo } from "@earendil-works/pi-env";
import { parse as parseYaml } from "yaml";

type PathApi = typeof posix;

export interface RemoteContextFile {
  readonly path: string;
  readonly content: string;
}

export interface RemoteSkill {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
}

export interface LockedEnvPromptContext {
  readonly cwd: string;
  readonly contextFiles: readonly RemoteContextFile[];
  readonly skills: readonly RemoteSkill[];
}

const CONTEXT_FILE_CANDIDATES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD"] as const;
const MAX_CONTEXT_FILE_BYTES = 256 * 1024;
const MAX_SKILL_FILE_BYTES = 256 * 1024;
const MAX_SKILL_LIST_ENTRIES = 5_000;
const SKILL_LIST_TIMEOUT_MS = 5_000;
const SKILL_READ_CONCURRENCY = 8;

interface SkillFrontmatter {
  name?: unknown;
  description?: unknown;
  "disable-model-invocation"?: unknown;
}

function isWindowsRemote(remoteInfo: Pick<RemoteInfo, "os" | "separator">): boolean {
  return remoteInfo.os === "windows" || remoteInfo.separator === "\\";
}

function getPathApi(isWin: boolean): PathApi {
  return isWin ? win32 : posix;
}

function normalizeForComparison(filePath: string, isWin: boolean): string {
  const normalized = (isWin ? win32 : posix).normalize(filePath);
  return isWin ? normalized.replace(/\//g, "\\").toLowerCase() : normalized;
}

function pathsEqual(a: string, b: string, isWin: boolean): boolean {
  return normalizeForComparison(a, isWin) === normalizeForComparison(b, isWin);
}

function isPathWithin(parent: string, child: string, isWin: boolean): boolean {
  const pathApi = getPathApi(isWin);
  const rel = pathApi.relative(
    normalizeForComparison(parent, isWin),
    normalizeForComparison(child, isWin),
  );
  return rel === "" || (!rel.startsWith("..") && !pathApi.isAbsolute(rel));
}

function stripBom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

function normalizeNewlines(content: string): string {
  return content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function extractFrontmatter(content: string): string | null {
  const normalized = normalizeNewlines(stripBom(content));
  if (!normalized.startsWith("---\n") && normalized !== "---") {
    return null;
  }
  const endIndex = normalized.indexOf("\n---", 3);
  if (endIndex === -1) {
    return null;
  }
  const afterClosing = normalized.slice(endIndex + 4);
  if (afterClosing.length > 0 && afterClosing[0] !== "\n") {
    return null;
  }
  return normalized.slice(4, endIndex);
}

function parseSkillFrontmatter(content: string): SkillFrontmatter | null {
  const yamlString = extractFrontmatter(content);
  if (yamlString === null) {
    return {};
  }
  try {
    const parsed: unknown = parseYaml(yamlString);
    if (parsed === null || parsed === undefined) {
      return {};
    }
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as SkillFrontmatter;
  } catch {
    return null;
  }
}

async function readSafeTextFile(
  env: ExecutionEnv,
  filePath: string,
  maxBytes: number,
  context: Context,
): Promise<string | null> {
  const infoRes = await env.fileInfo(filePath, context);
  if (!infoRes.ok) return null;
  if (infoRes.value.kind === "directory") return null;
  if (infoRes.value.size > maxBytes) return null;

  const textRes = await env.readTextFile(filePath, context);
  if (!textRes.ok) return null;
  return stripBom(textRes.value);
}

async function loadContextFileFromDir(
  env: ExecutionEnv,
  dir: string,
  pathApi: PathApi,
  context: Context,
): Promise<RemoteContextFile | null> {
  const candidatePaths = CONTEXT_FILE_CANDIDATES.map((name) => pathApi.join(dir, name));
  const infos = await Promise.all(candidatePaths.map((p) => env.fileInfo(p, context)));

  for (let i = 0; i < candidatePaths.length; i++) {
    const candidatePath = candidatePaths[i];
    const infoRes = infos[i];
    if (candidatePath === undefined || infoRes === undefined || !infoRes.ok) continue;
    if (infoRes.value.kind === "directory") continue;
    if (infoRes.value.size > MAX_CONTEXT_FILE_BYTES) continue;

    const textRes = await env.readTextFile(candidatePath, context);
    if (!textRes.ok) continue;
    return {
      path: candidatePath,
      content: stripBom(textRes.value),
    };
  }

  return null;
}

async function canonicalizeOrSelf(
  env: ExecutionEnv,
  filePath: string,
  context: Context,
): Promise<string> {
  const res = await env.canonicalPath(filePath, context);
  return res.ok ? res.value : filePath;
}

function collectAncestorDirs(startDir: string, pathApi: PathApi): string[] {
  const dirs: string[] = [];
  let current = pathApi.normalize(startDir);
  while (true) {
    dirs.push(current);
    const parent = pathApi.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

interface GitRootInfo {
  readonly repoDir: string;
  readonly gitEntryKind: FileInfo["kind"];
  readonly gitPath: string;
}

async function findNearestGitRoot(
  env: ExecutionEnv,
  ancestorDirs: readonly string[],
  pathApi: PathApi,
  context: Context,
): Promise<GitRootInfo | undefined> {
  const checks = await Promise.all(
    ancestorDirs.map(async (dir) => {
      const gitPath = pathApi.join(dir, ".git");
      const info = await env.fileInfo(gitPath, context);
      return info.ok ? { repoDir: dir, gitEntryKind: info.value.kind, gitPath } : undefined;
    }),
  );
  return checks.find((item): item is GitRootInfo => item !== undefined);
}

/**
 * Resolve the main repo context file shadowed by a nested linked worktree's own AGENTS file.
 * Mirrors pi-coding-agent's `findShadowedContextFile` so worktree checkouts nested inside a main
 * repository do not load the same repo-level AGENTS instructions twice.
 */
async function findShadowedContextFile(
  env: ExecutionEnv,
  gitRoot: GitRootInfo | undefined,
  worktreeContextFile: RemoteContextFile | null,
  pathApi: PathApi,
  isWin: boolean,
  context: Context,
): Promise<string | undefined> {
  if (gitRoot === undefined || gitRoot.gitEntryKind !== "file" || worktreeContextFile === null) {
    return undefined;
  }

  const gitFileRes = await env.readTextFile(gitRoot.gitPath, context);
  if (!gitFileRes.ok) return undefined;
  const match = /^gitdir:\s*(.+)$/m.exec(gitFileRes.value);
  const rawGitDir = match?.[1]?.trim();
  if (!rawGitDir) return undefined;

  const gitDir = pathApi.isAbsolute(rawGitDir)
    ? pathApi.normalize(rawGitDir)
    : pathApi.resolve(gitRoot.repoDir, rawGitDir);

  const commonDirFile = pathApi.join(gitDir, "commondir");
  const commonDirRes = await env.readTextFile(commonDirFile, context);
  if (!commonDirRes.ok) return undefined;
  const rawCommonDir = commonDirRes.value.trim();
  if (!rawCommonDir) return undefined;

  const resolvedCommonGitDir = pathApi.isAbsolute(rawCommonDir)
    ? pathApi.normalize(rawCommonDir)
    : pathApi.resolve(gitDir, rawCommonDir);

  const [commonGitDir, worktreeRoot] = await Promise.all([
    canonicalizeOrSelf(env, resolvedCommonGitDir, context),
    canonicalizeOrSelf(env, gitRoot.repoDir, context),
  ]);
  const mainRepoRoot = pathApi.dirname(commonGitDir);

  if (
    !isPathWithin(mainRepoRoot, worktreeRoot, isWin) ||
    pathsEqual(worktreeRoot, mainRepoRoot, isWin)
  ) {
    return undefined;
  }

  const mainGitCanonical = await canonicalizeOrSelf(
    env,
    pathApi.join(mainRepoRoot, ".git"),
    context,
  );
  if (!pathsEqual(mainGitCanonical, commonGitDir, isWin)) {
    return undefined;
  }

  return pathApi.join(mainRepoRoot, pathApi.basename(worktreeContextFile.path));
}

async function loadRemoteProjectContextFiles(
  env: ExecutionEnv,
  home: string,
  ancestorDirs: readonly string[],
  gitRoot: GitRootInfo | undefined,
  pathApi: PathApi,
  isWin: boolean,
  context: Context,
): Promise<RemoteContextFile[]> {
  const globalAgentDir = home ? pathApi.join(home, ".pi", "agent") : undefined;

  const [globalContext, ...ancestorResults] = await Promise.all([
    globalAgentDir
      ? loadContextFileFromDir(env, globalAgentDir, pathApi, context)
      : Promise.resolve(null),
    ...ancestorDirs.map((dir) => loadContextFileFromDir(env, dir, pathApi, context)),
  ]);

  const worktreeIdx = gitRoot
    ? ancestorDirs.findIndex((dir) => pathsEqual(dir, gitRoot.repoDir, isWin))
    : -1;
  const worktreeContextFile = worktreeIdx >= 0 ? (ancestorResults[worktreeIdx] ?? null) : null;
  const shadowedContextFile = await findShadowedContextFile(
    env,
    gitRoot,
    worktreeContextFile,
    pathApi,
    isWin,
    context,
  );

  const contextFiles: RemoteContextFile[] = [];
  const seenPaths = new Set<string>();

  const pushUnique = (file: RemoteContextFile): void => {
    const key = normalizeForComparison(file.path, isWin);
    if (seenPaths.has(key)) return;
    seenPaths.add(key);
    contextFiles.push(file);
  };

  if (globalContext !== null) {
    pushUnique(globalContext);
  }

  // Ancestor directories were collected from cwd -> root; emit root -> cwd.
  for (let i = ancestorDirs.length - 1; i >= 0; i--) {
    const dir = ancestorDirs[i];
    const file = ancestorResults[i];
    if (dir === undefined || file === undefined || file === null) continue;

    if (shadowedContextFile !== undefined) {
      const canonicalDir = await canonicalizeOrSelf(env, dir, context);
      const candidateCanonical = pathApi.join(canonicalDir, pathApi.basename(file.path));
      if (pathsEqual(candidateCanonical, shadowedContextFile, isWin)) {
        continue;
      }
    }

    pushUnique(file);
  }

  return contextFiles;
}

async function collectSkillFilesViaListDir(
  env: ExecutionEnv,
  dir: string,
  includeRootFiles: boolean,
  context: Context,
  visitedDirs: Set<string>,
  isWin: boolean,
): Promise<string[]> {
  const canonicalDir = await canonicalizeOrSelf(env, dir, context);
  const visitKey = normalizeForComparison(canonicalDir, isWin);
  if (visitedDirs.has(visitKey)) return [];
  visitedDirs.add(visitKey);

  const listRes = await env.listDir(dir, context);
  if (!listRes.ok) return [];

  const entries = [...listRes.value].sort((a, b) => a.name.localeCompare(b.name));

  // If this directory contains SKILL.md, treat it as a skill root and do not recurse further.
  for (const entry of entries) {
    if (entry.name !== "SKILL.md") continue;
    if (entry.kind === "file") {
      return [entry.path];
    }
    if (entry.kind === "symlink") {
      const targetInfo = await env.fileInfo(entry.path, context);
      if (targetInfo.ok && targetInfo.value.kind !== "directory") {
        return [entry.path];
      }
    }
  }

  const files: string[] = [];
  const subdirs: string[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (entry.kind === "directory") {
      subdirs.push(entry.path);
    } else if (entry.kind === "file") {
      if (includeRootFiles && entry.name.endsWith(".md")) {
        files.push(entry.path);
      }
    } else if (entry.kind === "symlink") {
      const targetInfo = await env.fileInfo(entry.path, context);
      if (!targetInfo.ok) continue;
      if (targetInfo.value.kind === "directory") {
        subdirs.push(entry.path);
      } else if (includeRootFiles && entry.name.endsWith(".md")) {
        files.push(entry.path);
      }
    }
  }

  if (subdirs.length > 0) {
    const nested = await Promise.all(
      subdirs.map((subdir) =>
        collectSkillFilesViaListDir(env, subdir, false, context, visitedDirs, isWin),
      ),
    );
    for (const group of nested) {
      files.push(...group);
    }
  }

  return files;
}

function splitPosixRel(relPath: string): { dir: string; base: string } {
  const slash = relPath.lastIndexOf("/");
  if (slash === -1) return { dir: "", base: relPath };
  return { dir: relPath.slice(0, slash), base: relPath.slice(slash + 1) };
}

function isUnderDir(relPath: string, dirPrefix: string): boolean {
  return dirPrefix === "" || relPath.startsWith(`${dirPrefix}/`);
}

async function collectSkillFilesFromDir(
  env: ExecutionEnv,
  rootDir: string,
  pathApi: PathApi,
  isWin: boolean,
  context: Context,
): Promise<string[]> {
  const rootInfo = await env.fileInfo(rootDir, context);
  if (!rootInfo.ok || rootInfo.value.kind === "file") {
    return [];
  }

  const visitedDirs = new Set<string>();

  if (typeof env.listFiles === "function") {
    const listingRes = await env.listFiles(
      rootDir,
      {
        hidden: false,
        gitignore: true,
        exclude: ["node_modules"],
        maxEntries: MAX_SKILL_LIST_ENTRIES,
        timeoutMs: SKILL_LIST_TIMEOUT_MS,
      },
      context,
    );

    if (listingRes.ok) {
      const entries: readonly FileListEntry[] = listingRes.value.entries;

      // Group entries by relative directory so we can enforce "SKILL.md stops recursion".
      const skillRootDirs = new Set<string>();
      for (const entry of entries) {
        const { dir, base } = splitPosixRel(entry.path);
        if (base === "SKILL.md" && entry.kind !== "directory") {
          skillRootDirs.add(dir);
        }
      }

      // Discard nested skill roots underneath an ancestor skill root.
      const effectiveSkillRoots = new Set<string>();
      const sortedRoots = [...skillRootDirs].sort((a, b) => a.length - b.length);
      for (const dir of sortedRoots) {
        let shadowed = false;
        for (const parent of effectiveSkillRoots) {
          if (parent === "" || dir === parent || dir.startsWith(`${parent}/`)) {
            shadowed = true;
            break;
          }
        }
        if (!shadowed) {
          effectiveSkillRoots.add(dir);
        }
      }

      const files: string[] = [];
      const symlinkDirsToWalk: Array<{ path: string; isRoot: boolean }> = [];

      const isInsideSkillRoot = (relPath: string): boolean => {
        for (const root of effectiveSkillRoots) {
          if (isUnderDir(relPath, root)) return true;
        }
        return false;
      };

      // Emit SKILL.md files for each effective skill root.
      for (const relDir of effectiveSkillRoots) {
        const fullPath =
          relDir === ""
            ? pathApi.join(rootDir, "SKILL.md")
            : pathApi.join(rootDir, ...relDir.split("/"), "SKILL.md");
        files.push(fullPath);
      }

      const rootIsSkill = effectiveSkillRoots.has("");

      if (!rootIsSkill) {
        for (const entry of entries) {
          if (isInsideSkillRoot(entry.path)) continue;
          const { dir, base } = splitPosixRel(entry.path);
          const fullPath = pathApi.join(rootDir, ...entry.path.split("/"));

          if (entry.kind === "file") {
            if (dir === "" && base.endsWith(".md")) {
              files.push(fullPath);
            }
          } else if (entry.kind === "symlink") {
            // listFiles does not follow symlinks; resolve symlinks outside skill roots.
            const targetInfo = await env.fileInfo(fullPath, context);
            if (!targetInfo.ok) continue;
            if (targetInfo.value.kind === "directory") {
              symlinkDirsToWalk.push({ path: fullPath, isRoot: false });
            } else if (dir === "" && base.endsWith(".md")) {
              files.push(fullPath);
            }
          }
        }
      }

      if (symlinkDirsToWalk.length > 0) {
        const rootCanonical = await canonicalizeOrSelf(env, rootDir, context);
        visitedDirs.add(normalizeForComparison(rootCanonical, isWin));
        const nested = await Promise.all(
          symlinkDirsToWalk.map(({ path: symDir, isRoot }) =>
            collectSkillFilesViaListDir(env, symDir, isRoot, context, visitedDirs, isWin),
          ),
        );
        for (const group of nested) {
          files.push(...group);
        }
      }

      return files;
    }
  }

  return collectSkillFilesViaListDir(env, rootDir, true, context, visitedDirs, isWin);
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = Array.from({ length: items.length }) as R[];
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      const item = items[index];
      if (item === undefined) continue;
      results[index] = await fn(item);
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function loadSkillFile(
  env: ExecutionEnv,
  filePath: string,
  pathApi: PathApi,
  context: Context,
): Promise<{ readonly skill: RemoteSkill | null; readonly realPath: string }> {
  const [content, realPath] = await Promise.all([
    readSafeTextFile(env, filePath, MAX_SKILL_FILE_BYTES, context),
    canonicalizeOrSelf(env, filePath, context),
  ]);
  if (content === null) {
    return { skill: null, realPath };
  }

  const frontmatter = parseSkillFrontmatter(content);
  if (frontmatter === null) {
    return { skill: null, realPath };
  }

  const description =
    typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (description.length === 0) {
    return { skill: null, realPath };
  }

  if (frontmatter["disable-model-invocation"] === true) {
    return { skill: null, realPath };
  }

  const rawName = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  const parentDirName = pathApi.basename(pathApi.dirname(filePath));
  const name = rawName || parentDirName;
  if (name.length === 0) {
    return { skill: null, realPath };
  }

  return {
    skill: {
      name,
      description,
      filePath,
    },
    realPath,
  };
}

async function loadRemoteSkills(
  env: ExecutionEnv,
  cwd: string,
  home: string,
  ancestorDirs: readonly string[],
  gitRoot: GitRootInfo | undefined,
  pathApi: PathApi,
  isWin: boolean,
  context: Context,
): Promise<RemoteSkill[]> {
  const userAgentsSkillsDir = home ? pathApi.join(home, ".agents", "skills") : undefined;
  const userPiSkillsDir = home ? pathApi.join(home, ".pi", "agent", "skills") : undefined;
  const projectPiSkillsDir = pathApi.join(cwd, ".pi", "skills");

  // Collect `<dir>/.agents/skills` from cwd up to git root (or filesystem root if outside git).
  const projectAgentsSkillDirs: string[] = [];
  for (const dir of ancestorDirs) {
    const candidate = pathApi.join(dir, ".agents", "skills");
    if (userAgentsSkillsDir === undefined || !pathsEqual(candidate, userAgentsSkillsDir, isWin)) {
      projectAgentsSkillDirs.push(candidate);
    }
    if (gitRoot !== undefined && pathsEqual(dir, gitRoot.repoDir, isWin)) {
      break;
    }
  }

  // Priority order matches pi-coding-agent: project skills before user skills.
  const rawSkillDirs: string[] = [
    projectPiSkillsDir,
    ...projectAgentsSkillDirs,
    ...(userPiSkillsDir ? [userPiSkillsDir] : []),
    ...(userAgentsSkillsDir ? [userAgentsSkillsDir] : []),
  ];

  const uniqueSkillDirs: string[] = [];
  const seenDirKeys = new Set<string>();
  for (const dir of rawSkillDirs) {
    const key = normalizeForComparison(dir, isWin);
    if (seenDirKeys.has(key)) continue;
    seenDirKeys.add(key);
    uniqueSkillDirs.push(dir);
  }

  const discoveredPerDir = await Promise.all(
    uniqueSkillDirs.map((dir) => collectSkillFilesFromDir(env, dir, pathApi, isWin, context)),
  );
  const allFilePaths = discoveredPerDir.flat();
  if (allFilePaths.length === 0) return [];

  const loaded = await mapWithConcurrency(allFilePaths, SKILL_READ_CONCURRENCY, (filePath) =>
    loadSkillFile(env, filePath, pathApi, context),
  );

  const skillByName = new Map<string, RemoteSkill>();
  const seenRealPaths = new Set<string>();
  for (const item of loaded) {
    if (item.skill === null) continue;
    const realKey = normalizeForComparison(item.realPath, isWin);
    if (seenRealPaths.has(realKey)) continue;
    if (skillByName.has(item.skill.name)) continue;
    seenRealPaths.add(realKey);
    skillByName.set(item.skill.name, item.skill);
  }

  return Array.from(skillByName.values());
}

/**
 * Discover AGENTS.md project context files and skills from a connected remote pi-env environment.
 * Intended to be called once per conversation and locked for the rest of that conversation.
 */
export async function loadRemotePromptContext(
  env: ExecutionEnv,
  remoteInfo: RemoteInfo,
  context: Context,
): Promise<LockedEnvPromptContext> {
  const isWin = isWindowsRemote(remoteInfo);
  const pathApi = getPathApi(isWin);
  const cwd = pathApi.normalize(env.cwd);
  const home = remoteInfo.home ? pathApi.normalize(remoteInfo.home) : "";
  const ancestorDirs = collectAncestorDirs(cwd, pathApi);
  const gitRoot = await findNearestGitRoot(env, ancestorDirs, pathApi, context);

  const [contextFiles, skills] = await Promise.all([
    loadRemoteProjectContextFiles(env, home, ancestorDirs, gitRoot, pathApi, isWin, context),
    loadRemoteSkills(env, cwd, home, ancestorDirs, gitRoot, pathApi, isWin, context),
  ]);

  return {
    cwd,
    contextFiles,
    skills,
  };
}
