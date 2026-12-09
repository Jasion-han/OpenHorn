import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";
import * as schema from "db";
import { drizzle } from "drizzle-orm/libsql";
import { assertIsolatedTestDatabase } from "./testDatabaseGuard";

const defaultDbFilePath = fileURLToPath(new URL("../../../../data/openhorn.db", import.meta.url));
const defaultDbUrl = `file:${defaultDbFilePath}`;

/** The URL the client below was opened with (bootstrap derives the backup location from it). */
export const databaseUrl = process.env.DATABASE_URL || defaultDbUrl;

assertIsolatedTestDatabase(databaseUrl, defaultDbFilePath);

if (databaseUrl.startsWith("file:")) {
  const rawPath = databaseUrl.slice("file:".length).split("?")[0];
  if (rawPath && rawPath !== ":memory:") {
    try {
      mkdirSync(path.dirname(path.resolve(rawPath)), { recursive: true });
    } catch {
      /* best-effort directory creation */
    }
  }
}

const rawClient = createClient({
  url: databaseUrl,
});

const isLocalSqlite =
  databaseUrl === ":memory:" ||
  (!databaseUrl.startsWith("libsql:") && !databaseUrl.startsWith("http"));

const LOCAL_PRAGMA_STATEMENTS = [
  "PRAGMA foreign_keys = ON;",
  "PRAGMA busy_timeout = 5000;",
  "PRAGMA synchronous = NORMAL;",
  "PRAGMA cache_size = -64000;",
  "PRAGMA temp_store = MEMORY;",
  "PRAGMA mmap_size = 268435456;",
];

/**
 * `@libsql/client`'s local Sqlite3Client nulls its internal `#db` handle on
 * every `transaction()` call and lazily opens a fresh SQLite handle on the next
 * operation without re-applying connection-scoped PRAGMAs (silently reverting
 * `foreign_keys` to OFF and `busy_timeout` to 0ms).
 *
 * This proxy re-applies all required correctness & performance PRAGMAs whenever
 * a fresh underlying handle is opened (on startup and after each transaction).
 */
function installPragmaPreservingWrappers(target: ReturnType<typeof createClient>) {
  if (!isLocalSqlite) return target;

  let needsPragmas = true;
  let applyingPragmas: Promise<void> | null = null;
  let walApplied = databaseUrl === ":memory:";

  const origExecute = target.execute.bind(target);
  const origBatch = target.batch.bind(target);
  const origExecuteMultiple = target.executeMultiple.bind(target);
  const origTransaction = target.transaction.bind(target);

  const ensurePragmas = async () => {
    if (!needsPragmas) return;
    if (applyingPragmas) {
      await applyingPragmas;
      return;
    }
    applyingPragmas = (async () => {
      for (const stmt of LOCAL_PRAGMA_STATEMENTS) {
        await origExecute(stmt);
      }
      if (!walApplied) {
        await origExecute("PRAGMA journal_mode = WAL;").catch(() => {});
        walApplied = true;
      }
      needsPragmas = false;
    })().finally(() => {
      applyingPragmas = null;
    });
    await applyingPragmas;
  };

  target.execute = (async (...args: Parameters<typeof origExecute>) => {
    await ensurePragmas();
    return origExecute(...args);
  }) as typeof target.execute;

  target.batch = (async (...args: Parameters<typeof origBatch>) => {
    await ensurePragmas();
    return origBatch(...args);
  }) as typeof target.batch;

  target.executeMultiple = (async (...args: Parameters<typeof origExecuteMultiple>) => {
    await ensurePragmas();
    return origExecuteMultiple(...args);
  }) as typeof target.executeMultiple;

  target.transaction = (async (...args: Parameters<typeof origTransaction>) => {
    await ensurePragmas();
    // `origTransaction()` transfers the current handle to the tx and resets
    // `target.#db = null`, so the next non-tx call needs PRAGMAs re-applied.
    needsPragmas = true;
    return origTransaction(...args);
  }) as typeof target.transaction;

  return target;
}

export const client = installPragmaPreservingWrappers(rawClient);

export const db = drizzle(client, { schema });
