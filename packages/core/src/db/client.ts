import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type BunSQLiteDatabase, drizzle } from "drizzle-orm/bun-sqlite";
import { type Migration, type MigrationRunResult, runMigrations } from "./migrations.ts";
import { dockyardSchema } from "./schema.ts";

export type DockyardDb = BunSQLiteDatabase<typeof dockyardSchema>;

export interface OpenDatabaseOptions {
  migrate?: boolean;
  backupDir?: string;
  migrations?: readonly Migration[];
}

export interface DockyardDatabaseHandle {
  db: DockyardDb;
  sqlite: Database;
  migrationResult: MigrationRunResult | null;
  close: () => void;
}

export function openDatabase(
  dbPath: string,
  options: OpenDatabaseOptions = {},
): DockyardDatabaseHandle {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const sqlite = new Database(dbPath, { create: true });

  // Configure SQLite pragmas for safe concurrent WAL access
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  sqlite.exec("PRAGMA synchronous = NORMAL;");

  let migrationResult: MigrationRunResult | null = null;
  if (options.migrate !== false) {
    migrationResult = runMigrations(sqlite, {
      dbPath,
      backupDir: options.backupDir,
      migrations: options.migrations,
    });
  }

  const db = drizzle(sqlite, { schema: dockyardSchema });

  return {
    db,
    sqlite,
    migrationResult,
    close: () => {
      sqlite.close();
    },
  };
}
