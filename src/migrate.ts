import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import type { Logger } from "pino";

export type MigrateOptions = {
  pool: Pool;
  logger: Logger;
  /** The drizzle-kit output folder: <tag>.sql files and meta/_journal.json. */
  migrationsFolder: string;
  /** "nextshop:catalog-service:migrations" or "nextshop:order-service:migrations". */
  lockName: string;
  /** How long to wait for Postgres to accept connections. Default 30 000 ms. */
  connectTimeoutMs?: number;
  /** How long to wait for another instance's lock. Default 60 000 ms. */
  lockTimeoutMs?: number;
};

const TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "57P03", // cannot_connect_now: the server is starting up
  "08001",
  "08006",
]);

function isTransient(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true;
  // AggregateError (IPv4 + IPv6 both refused) carries the codes on its members.
  if (error instanceof AggregateError) return error.errors.some(isTransient);
  return /timeout exceeded when trying to connect|Connection terminated/i.test(error.message);
}

/** Retries `SELECT 1` while Postgres is still coming up. Wrong credentials or a missing database fail at once. */
async function waitForDatabase(pool: Pool, logger: Logger, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let announced = false;
  for (;;) {
    try {
      await pool.query("SELECT 1");
      return;
    } catch (error) {
      if (!isTransient(error) || Date.now() >= deadline) throw error;
      if (!announced) {
        logger.info({ err: error }, "waiting for the database to accept connections");
        announced = true;
      }
      await sleep(1000);
    }
  }
}

async function acquireLock(client: PoolClient, lockName: string, timeoutMs: number, logger: Logger): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let announced = false;
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
      [lockName]
    );
    if (rows[0]?.locked) return;
    if (Date.now() >= deadline) {
      throw new Error(`gave up after ${timeoutMs} ms waiting for the migration lock "${lockName}"`);
    }
    if (!announced) {
      logger.info({ lockName }, "another instance is migrating the database; waiting for the migration lock");
      announced = true;
    }
    await sleep(500);
  }
}

type Journal = { entries: { tag: string; when: number }[] };

/**
 * The out-of-order guard. Drizzle's migrator reads only the newest row of drizzle.__drizzle_migrations (by
 * `created_at`, which holds the journal entry's `when`) and runs the journal entries whose `when` is later, so an entry
 * merged after a newer one was deployed would be skipped silently. This throws instead, naming every such entry, and
 * otherwise returns the tags the migrator is about to apply. Applied rows the journal doesn't list are fine: that's an
 * older image running after a rollback.
 */
async function pendingMigrations(client: PoolClient, migrationsFolder: string): Promise<string[]> {
  const journal = JSON.parse(await readFile(join(migrationsFolder, "meta", "_journal.json"), "utf8")) as Journal;
  const {
    rows: [table],
  } = await client.query<{ present: boolean }>(
    "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present"
  );
  // The migrator creates the table on its first run, so a fresh database has none: nothing is applied yet. pg returns
  // bigint as a string, hence Number().
  const applied = table?.present
    ? (await client.query<{ created_at: string | null }>("SELECT created_at FROM drizzle.__drizzle_migrations")).rows
        .map((row) => Number(row.created_at))
    : [];
  const newest = Math.max(0, ...applied);
  const skipped = journal.entries.filter((entry) => entry.when <= newest && !applied.includes(entry.when));
  if (skipped.length > 0) {
    throw new Error(
      `migrations ${skipped.map((entry) => entry.tag).join(", ")} are older than the newest applied migration and ` +
        "were never applied; regenerate them on top of main"
    );
  }
  return journal.entries.filter((entry) => entry.when > newest).map((entry) => entry.tag);
}

/**
 * Brings the database up to date at startup without two instances ever migrating at once: wait for Postgres, take the
 * advisory lock `lockName` on a dedicated client, run the out-of-order guard, call `fn` (Drizzle's migrator, which runs
 * on another pooled connection while the dedicated client keeps holding the lock), then unlock and destroy the
 * dedicated client. Throws on failure, without calling `fn` when the guard refuses.
 */
export async function migrate(fn: () => Promise<void>, options: MigrateOptions): Promise<void> {
  const { pool, logger, migrationsFolder, lockName, connectTimeoutMs = 30_000, lockTimeoutMs = 60_000 } = options;
  // With one connection, fn() would queue for the connection the lock holds: it would wait forever, or fail with a pool
  // timeout that doesn't say why.
  if (pool.options.max < 2) {
    throw new Error(
      `migrate() needs a pool of at least 2 connections, and this one allows ${pool.options.max}: one holds the ` +
        "migration lock while fn() migrates on another"
    );
  }

  await waitForDatabase(pool, logger, connectTimeoutMs);

  const client = await pool.connect();
  let locked = false;
  try {
    await acquireLock(client, lockName, lockTimeoutMs, logger);
    locked = true;

    const pending = await pendingMigrations(client, migrationsFolder);
    if (pending.length > 0) logger.info({ migrations: pending }, "applying migrations");
    await fn();
    logger.info(pending.length > 0 ? "migrations applied" : "database schema is up to date");
  } finally {
    if (locked) {
      await client
        .query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockName])
        .catch((error: unknown) => logger.warn({ err: error }, "could not release the migration lock"));
    }
    // Close this connection rather than pooling it: a session-level lock dies with its session, whatever happened.
    client.release(true);
  }
}

/** migrate(), or log `fatal` and exit 1, so the container restarts instead of serving an unmigrated schema. */
export async function migrateOrExit(fn: () => Promise<void>, options: MigrateOptions): Promise<void> {
  try {
    await migrate(fn, options);
  } catch (error) {
    options.logger.fatal({ err: error }, "database migration failed");
    process.exit(1);
  }
}
