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

export const client = createClient({
  url: databaseUrl,
});

export const db = drizzle(client, { schema });
