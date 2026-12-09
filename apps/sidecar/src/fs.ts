import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  assertExistingPathInsideWorkspace,
  ensureParentDirExists,
  resolvePathInsideWorkspace,
  resolveWritePathInsideWorkspace,
  writeFileNoFollow,
} from "./workspace";

export type FsEntry = {
  name: string;
  path: string;
  kind: "file" | "dir";
  size?: number;
  mtimeMs?: number;
};

// Legacy: hides any leftover `.openhorn/` dir from workspace listings.
// Nothing writes `.openhorn/` into the workspace anymore (snapshots moved to
// `~/.openhorn/`, skills materialization removed). Can be removed once all
// users have migrated.
function shouldHideName(name: string) {
  return name === ".openhorn";
}

const MAX_FS_READ_BYTES = 10 * 1024 * 1024;
const STAT_BATCH_SIZE = 64;

export async function fsList(input: {
  workspaceRoot: string;
  dir: string;
}): Promise<{ entries: FsEntry[] }> {
  const resolvedDir = resolvePathInsideWorkspace({
    workspaceRoot: input.workspaceRoot,
    targetPath: input.dir,
  });
  await assertExistingPathInsideWorkspace({
    workspaceRoot: input.workspaceRoot,
    resolvedPath: resolvedDir,
  });

  const entries = await readdir(resolvedDir, { withFileTypes: true });
  const visible = entries.filter((entry) => !shouldHideName(entry.name));
  const results: FsEntry[] = [];

  for (let i = 0; i < visible.length; i += STAT_BATCH_SIZE) {
    const batch = visible.slice(i, i + STAT_BATCH_SIZE);
    const batchEntries = await Promise.all(
      batch.map(async (entry): Promise<FsEntry> => {
        const kind: FsEntry["kind"] = entry.isDirectory() ? "dir" : "file";
        const full = path.join(resolvedDir, entry.name);
        let s: { size: number; mtimeMs: number } | null = null;
        try {
          const st = await stat(full);
          s = { size: st.size, mtimeMs: st.mtimeMs };
        } catch {
          // ignore
        }
        return {
          name: entry.name,
          path: path.relative(input.workspaceRoot, full),
          kind,
          size: s?.size,
          mtimeMs: s?.mtimeMs,
        };
      }),
    );
    results.push(...batchEntries);
  }

  results.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return { entries: results };
}

export async function fsReadText(input: {
  workspaceRoot: string;
  filePath: string;
}): Promise<{ content: string }> {
  const resolved = resolvePathInsideWorkspace({
    workspaceRoot: input.workspaceRoot,
    targetPath: input.filePath,
  });
  await assertExistingPathInsideWorkspace({
    workspaceRoot: input.workspaceRoot,
    resolvedPath: resolved,
  });
  const st = await stat(resolved);
  if (st.size > MAX_FS_READ_BYTES) {
    throw new Error(
      `File exceeds maximum readable size (${Math.round(st.size / (1024 * 1024))}MB > 10MB)`,
    );
  }
  const content = await readFile(resolved, "utf8");
  return { content };
}

export async function fsWriteText(input: {
  workspaceRoot: string;
  filePath: string;
  content: string;
}): Promise<{ ok: true }> {
  // Use the write-aware resolver: it lexically rejects "../" and absolute
  // paths, then realpaths the existing file (or its deepest existing
  // ancestor) to ensure no symlink in the chain points outside the
  // workspace. Without this, planting a symlink inside the workspace
  // would let a write escape to anywhere on disk.
  const resolved = await resolveWritePathInsideWorkspace({
    workspaceRoot: input.workspaceRoot,
    targetPath: input.filePath,
  });
  await ensureParentDirExists(resolved);
  // O_NOFOLLOW on the final component closes the symlink TOCTOU window between
  // the boundary check above and the write.
  await writeFileNoFollow(resolved, input.content);
  return { ok: true };
}
