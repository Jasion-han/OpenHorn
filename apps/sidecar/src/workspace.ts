import { constants as fsConstants } from "node:fs";
import { mkdir, open, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function ensureNoNullBytes(input: string) {
  if (input.includes("\0")) {
    throw new Error("Invalid path");
  }
}

/**
 * Builds the per-OS list of paths that are NEVER acceptable as a sidecar
 * workspace root. This is intentionally a deny-list (the user picks the
 * workspace through a Tauri dialog so the input itself is trusted), but
 * we still refuse a few obviously dangerous targets.
 *
 * Exported so tests can confirm coverage of the standard suspects.
 */
export function getForbiddenWorkspaceRoots(homeDirOverride?: string): string[] {
  const home = homeDirOverride ?? os.homedir();
  const homeChildren = (children: string[]) => children.map((child) => path.join(home, child));
  return [
    "/",
    "/bin",
    "/sbin",
    "/etc",
    "/usr",
    "/var",
    "/tmp",
    "/dev",
    "/private",
    "/private/etc",
    "/private/var",
    "/private/tmp",
    "/System",
    "/Library",
    "/opt",
    "/root",
    "/boot",
    "/proc",
    "/sys",
    "C:\\",
    "C:\\Windows",
    "C:\\Program Files",
    "C:\\Program Files (x86)",
    home,
    ...homeChildren([
      ".ssh",
      ".aws",
      ".gnupg",
      ".config",
      ".kube",
      ".docker",
      "Library",
      "Library/Keychains",
      "Library/Application Support",
      "Desktop",
      "Documents",
      "Pictures",
      "Music",
      "Movies",
      "AppData",
    ]),
  ];
}

/**
 * Sensitive system and credential directories whose entire subtrees are never
 * acceptable as a workspace root (e.g. `/etc/ssh`, `~/.ssh/config.d`,
 * `~/.aws/sso`, `~/Library/Application Support/...`).
 */
export function getForbiddenWorkspaceSubtrees(homeDirOverride?: string): string[] {
  const home = homeDirOverride ?? os.homedir();
  const homeChildren = (children: string[]) => children.map((child) => path.join(home, child));
  return [
    "/bin",
    "/sbin",
    "/etc",
    "/usr",
    "/dev",
    "/private/etc",
    "/System",
    "/root",
    "/boot",
    "/proc",
    "/sys",
    "C:\\Windows",
    "C:\\Program Files",
    "C:\\Program Files (x86)",
    ...homeChildren([
      ".ssh",
      ".aws",
      ".gnupg",
      ".config",
      ".kube",
      ".docker",
      "Library/Keychains",
      "Library/Application Support",
    ]),
  ];
}

export class ForbiddenWorkspaceRootError extends Error {
  constructor(root: string) {
    super(`Workspace root is not allowed: ${root}`);
    this.name = "ForbiddenWorkspaceRootError";
  }
}

export async function canonicalizeWorkspaceRoot(root: string): Promise<string> {
  ensureNoNullBytes(root);
  const real = await realpath(root);

  const forbidden = getForbiddenWorkspaceRoots();
  for (const denied of forbidden) {
    if (real === denied) {
      throw new ForbiddenWorkspaceRootError(real);
    }
  }
  const forbiddenSubtrees = getForbiddenWorkspaceSubtrees();
  for (const deniedSubtree of forbiddenSubtrees) {
    if (isInside(deniedSubtree, real)) {
      throw new ForbiddenWorkspaceRootError(real);
    }
  }
  return real;
}

/** Folder name used for the default workspace under the user's home dir. */
export const DEFAULT_WORKSPACE_DIR_NAME = "OpenHorn Workspace";

/**
 * Resolves (and creates, if missing) the workspace used when the client did not
 * pick one.
 *
 * This must return a root that `canonicalizeWorkspaceRoot` accepts. The previous
 * default was "/tmp", which is on the deny-list — so setting the workspace
 * always threw, the error was swallowed client-side, `workspaceRoot` stayed
 * null, and the agent silently fell back to running in the user's HOME (also
 * denied). A dedicated sub-directory keeps the default both valid and boring.
 */
export async function resolveDefaultWorkspaceRoot(homeDirOverride?: string): Promise<string> {
  const home = homeDirOverride ?? os.homedir();
  const target = path.join(home, DEFAULT_WORKSPACE_DIR_NAME);
  await mkdir(target, { recursive: true });
  return canonicalizeWorkspaceRoot(target);
}

function rootWithTrailingSep(workspaceRoot: string): string {
  return workspaceRoot.endsWith(path.sep) ? workspaceRoot : `${workspaceRoot}${path.sep}`;
}

function isInside(workspaceRoot: string, candidate: string): boolean {
  return candidate === workspaceRoot || candidate.startsWith(rootWithTrailingSep(workspaceRoot));
}

export function resolvePathInsideWorkspace(input: {
  workspaceRoot: string;
  targetPath: string;
}): string {
  ensureNoNullBytes(input.targetPath);

  if (path.isAbsolute(input.targetPath)) {
    throw new Error("Path must be workspace-relative");
  }

  const resolved = path.resolve(input.workspaceRoot, input.targetPath);
  if (!isInside(input.workspaceRoot, resolved)) {
    throw new Error("Path escapes workspace");
  }

  return resolved;
}

export async function assertExistingPathInsideWorkspace(input: {
  workspaceRoot: string;
  resolvedPath: string;
}): Promise<void> {
  const rp = await realpath(input.resolvedPath);
  if (!isInside(input.workspaceRoot, rp)) {
    throw new Error("Path escapes workspace");
  }
}

/**
 * Verifies that `candidatePath` stays inside `rootDir` even after following
 * symlinks. If the target does not exist yet (speculative read), validates the
 * deepest existing ancestor so a symlinked directory cannot escape `rootDir`.
 */
export async function assertReadPathInsideRoot(input: {
  rootDir: string;
  candidatePath: string;
}): Promise<void> {
  let realRoot: string;
  try {
    realRoot = await realpath(input.rootDir);
  } catch {
    realRoot = path.resolve(input.rootDir);
  }

  let current = path.resolve(input.candidatePath);
  while (true) {
    try {
      const rp = await realpath(current);
      if (!isInside(realRoot, rp)) {
        throw new Error("Path escapes workspace");
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw error;
      }
      const next = path.dirname(current);
      if (next === current) {
        throw new Error("Path escapes workspace");
      }
      current = next;
    }
  }
}

/**
 * Resolves a workspace-relative target for a *write* operation.
 *
 * Unlike `assertExistingPathInsideWorkspace` (which only works on paths
 * that already exist), write operations must also be safe when the target
 * file is brand new. To prevent symlink-based escapes we:
 *
 *   1. Reject absolute paths and `..` traversal at the lexical level
 *      (via resolvePathInsideWorkspace).
 *   2. realpath the deepest existing ancestor of the target. The result
 *      must still be inside the workspace, otherwise some component of
 *      the path is a symlink that points outside.
 *   3. If the target itself already exists, realpath it directly — this
 *      catches the "symlink file inside workspace pointing at an outside
 *      file" case.
 *
 * Returns the lexically-resolved (not symlink-followed) path that the
 * caller should pass to `writeFile`. We deliberately do not return the
 * realpath, because some callers want to keep the write inside the
 * workspace tree even if a non-escaping symlink is involved.
 *
 * NOTE: this is a check-then-use validation, so on its own it is subject to
 * a symlink TOCTOU — a path component could be swapped for an escaping
 * symlink between this check and the eventual write. To close that window,
 * perform the actual write with `writeFileNoFollow` (below), which refuses
 * to follow a terminal symlink. The intermediate directories were already
 * realpath-validated here, so only the final component needs O_NOFOLLOW.
 */
export async function resolveWritePathInsideWorkspace(input: {
  workspaceRoot: string;
  targetPath: string;
}): Promise<string> {
  const lexical = resolvePathInsideWorkspace({
    workspaceRoot: input.workspaceRoot,
    targetPath: input.targetPath,
  });

  // Case 1: target already exists. realpath the target itself.
  try {
    const targetStat = await stat(lexical);
    if (targetStat) {
      const realTarget = await realpath(lexical);
      if (!isInside(input.workspaceRoot, realTarget)) {
        throw new Error("Path escapes workspace");
      }
      return lexical;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
    // fall through to ancestor check
  }

  // Case 2: target does not exist. Walk up until we find an ancestor that
  // does, realpath it, and confirm it's still inside the workspace. This
  // catches symlinked parent directories that point outside.
  let ancestor = path.dirname(lexical);
  while (true) {
    try {
      const realAncestor = await realpath(ancestor);
      if (!isInside(input.workspaceRoot, realAncestor)) {
        throw new Error("Path escapes workspace");
      }
      return lexical;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw error;
      }
      const next = path.dirname(ancestor);
      if (next === ancestor) {
        // Walked all the way up without finding an existing ancestor.
        // That should never happen given lexical is inside workspaceRoot
        // and workspaceRoot itself exists.
        throw new Error("Unable to resolve ancestor");
      }
      ancestor = next;
    }
  }
}

export async function ensureParentDirExists(filePath: string) {
  await mkdir(path.dirname(filePath), { recursive: true });
}

/**
 * Writes `content` to `filePath`, opening the final path component with
 * O_NOFOLLOW so a terminal symlink cannot be followed. Paired with
 * `resolveWritePathInsideWorkspace`: the resolver validates the path is inside
 * the workspace, and this write refuses to follow a symlink that was swapped
 * in after that check (symlink TOCTOU), failing with ELOOP instead of escaping.
 * Regular new-file writes and overwrites of regular files behave normally.
 */
export async function writeFileNoFollow(filePath: string, content: string): Promise<void> {
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW;
  const handle = await open(filePath, flags, 0o666);
  try {
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Converts an absolute-or-relative path into a workspace-relative form.
 *
 * The `resolvePathInsideWorkspace` / `resolveWritePathInsideWorkspace`
 * helpers reject absolute paths outright, but tool-calling models
 * frequently emit absolute paths that happen to live inside the workspace.
 * Call this function first to normalise the input.
 */
export function toWorkspaceRelative(workspaceRoot: string, candidate: string): string {
  if (candidate.startsWith("/")) {
    const rootWithSep = workspaceRoot.endsWith("/") ? workspaceRoot : `${workspaceRoot}/`;
    if (candidate === workspaceRoot) return ".";
    if (candidate.startsWith(rootWithSep)) {
      return candidate.slice(rootWithSep.length);
    }
    // Outside workspace — leave absolute so the downstream resolver throws.
    return candidate;
  }
  return candidate;
}
