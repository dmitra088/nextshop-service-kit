import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, type Pool, type PoolClient } from "pg";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, createPool, migrate, migrateOrExit, type Logger, type MigrateOptions } from "../src/index.js";
import { testDatabases } from "./test-databases.js";

const LOCK_NAME = "nextshop:catalog-service:migrations";
// A drizzle-kit journal `when`: milliseconds, so drizzle stores it as a bigint, which pg hands back as a string.
const T0 = 1_795_070_306_702;

type Entry = { level: string; msg?: string; err?: Record<string, unknown>; [key: string]: unknown };
type JournalEntry = { tag: string; when: number };
type Instance = { pool: Pool; logger: Logger; entries: () => Entry[] };

// Connected while the file loads: without Postgres the whole file fails, saying how to start it, and no test is
// reported as skipped.
const databases = await testDatabases();
const pools: Pool[] = [];
const folders: string[] = [];

/** One service instance: its own pool, and a logger whose JSON lines the test can read. */
function instance(
  url: string,
  options: { max?: number; connectionTimeoutMs?: number; onLine?: (entry: Entry) => void } = {}
): Instance {
  const entries: Entry[] = [];
  const logger = createLogger("catalog-service", {
    level: "info",
    destination: {
      write(line: string) {
        const entry = JSON.parse(line) as Entry;
        entries.push(entry);
        options.onLine?.(entry);
      },
    },
  });
  const pool = createPool(url, {
    max: options.max ?? 3,
    connectionTimeoutMs: options.connectionTimeoutMs,
    logger,
    applicationName: "service-kit-migrate-test",
  });
  pools.push(pool);
  return { pool, logger, entries: () => entries };
}

function optionsFor(target: Instance, migrationsFolder: string, extra: Partial<MigrateOptions> = {}): MigrateOptions {
  return { pool: target.pool, logger: target.logger, migrationsFolder, lockName: LOCK_NAME, ...extra };
}

/**
 * A drizzle-kit output folder under the OS temp dir: meta/_journal.json listing `entries` in this order, and one
 * <tag>.sql per entry that creates a table named after its tag.
 */
async function migrationsFolder(entries: JournalEntry[]): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "service-kit-migrations-"));
  folders.push(folder);
  await mkdir(join(folder, "meta"));
  const journal = {
    version: "7",
    dialect: "postgresql",
    entries: entries.map(({ tag, when }, idx) => ({ idx, version: "7", when, tag, breakpoints: true })),
  };
  await writeFile(join(folder, "meta", "_journal.json"), JSON.stringify(journal, null, 2));
  for (const { tag } of entries) await writeFile(join(folder, `${tag}.sql`), `CREATE TABLE "${tag}" ("id" integer);\n`);
  return folder;
}

/**
 * Stands in for drizzle-orm 0.45.4's node-postgres migrator, which service-kit doesn't depend on, and does what it
 * does: create drizzle.__drizzle_migrations if needed, read its newest row by created_at, then, in one transaction on a
 * pooled connection, run every journal entry with a later `when` and record it with created_at = that `when`.
 */
async function drizzleMigrate(pool: Pool, folder: string): Promise<void> {
  const { entries } = JSON.parse(await readFile(join(folder, "meta", "_journal.json"), "utf8")) as {
    entries: JournalEntry[];
  };
  await pool.query('CREATE SCHEMA IF NOT EXISTS "drizzle"');
  await pool.query(
    'CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" ' +
      "(id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)"
  );
  const {
    rows: [newest],
  } = await pool.query<{ created_at: string }>(
    'SELECT created_at FROM "drizzle"."__drizzle_migrations" ORDER BY created_at DESC LIMIT 1'
  );
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const entry of entries) {
      if (newest && Number(newest.created_at) >= entry.when) continue;
      const sql = await readFile(join(folder, `${entry.tag}.sql`), "utf8");
      await client.query(sql);
      await client.query('INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at") VALUES ($1, $2)', [
        createHash("sha256").update(sql).digest("hex"),
        entry.when,
      ]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** The `created_at` of every applied migration, oldest first. */
async function appliedWhens(pool: Pool): Promise<number[]> {
  const { rows } = await pool.query<{ created_at: string }>(
    'SELECT created_at FROM "drizzle"."__drizzle_migrations" ORDER BY id'
  );
  return rows.map((row) => Number(row.created_at));
}

/** The backends holding an advisory lock in `database`. pg_locks lists every database's locks, so ask by name. */
async function advisoryLockHolders(database: string): Promise<number[]> {
  const { rows } = await databases.admin.query<{ pid: number }>(
    `SELECT l.pid FROM pg_locks l JOIN pg_database d ON d.oid = l.database
      WHERE l.locktype = 'advisory' AND l.granted AND d.datname = $1`,
    [database]
  );
  return rows.map((row) => row.pid);
}

async function backendExists(pid: number): Promise<boolean> {
  const { rows } = await databases.admin.query<{ exists: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = $1) AS exists",
    [pid]
  );
  return rows[0]?.exists === true;
}

/** pg's Client keeps its backend's process id in `processID`, which @types/pg doesn't declare. */
const backendPid = (client: PoolClient): number => (client as unknown as { processID: number }).processID;

/** What the dedicated client runs last whenever it took the lock. */
const UNLOCK = ["SELECT pg_advisory_unlock(hashtextextended($1, 0))", [LOCK_NAME]];

/**
 * Watches `pool` for what migrate() must do with its dedicated client: `release(true)`, which makes pg-pool close the
 * connection (and emit `remove` once it has) instead of keeping it for the next caller. Every client the pool hands
 * out records its statements too: closing the session frees the lock by itself, so only they show the unlock.
 */
function watchReleases(pool: Pool) {
  const releasedWithTrue: PoolClient[] = [];
  const removed: PoolClient[] = [];
  const statements = new Map<PoolClient, () => unknown[][]>();
  pool.on("acquire", (client) => {
    const query = vi.spyOn(client, "query");
    // Text and values; pool.query also passes a callback.
    statements.set(client, () => query.mock.calls.map((call) => call.slice(0, 2)));
  });
  pool.on("release", (err, client) => {
    // pg-pool passes on whatever release() was given; @types/pg calls it an Error.
    if ((err as unknown) === true) releasedWithTrue.push(client);
  });
  pool.on("remove", (client) => removed.push(client));
  return { releasedWithTrue, removed, statementsOf: (client: PoolClient) => statements.get(client)?.() ?? [] };
}

/** Exactly one client was released with `true`; it left the pool and its server session ended. Returns it. */
async function expectDedicatedClientDestroyed(watch: ReturnType<typeof watchReleases>): Promise<PoolClient> {
  expect(watch.releasedWithTrue).toHaveLength(1);
  const dedicated = watch.releasedWithTrue[0]!;
  await vi.waitFor(() => expect(watch.removed).toContain(dedicated), { timeout: 5_000 });
  await vi.waitFor(async () => expect(await backendExists(backendPid(dedicated))).toBe(false), { timeout: 5_000 });
  return dedicated;
}

/** A local port nothing listens on: take an ephemeral one, then let it go. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error
  );

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
});

afterAll(async () => {
  await databases.dropAll();
  await Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true })));
}, 60_000);

describe("migrate", { timeout: 30_000 }, () => {
  it("holds the lock on a dedicated client while fn migrates on another, then unlocks and destroys it", async () => {
    // A fresh database: no drizzle schema yet, which the guard reads as nothing applied.
    const db = await databases.create();
    const folder = await migrationsFolder([
      { tag: "0000_init", when: T0 },
      { tag: "0001_seed", when: T0 + 60_000 },
    ]);
    const service = instance(db.url);
    const watch = watchReleases(service.pool);
    let holders: number[] = [];
    let fnPid: number | undefined;

    await migrate(async () => {
      holders = await advisoryLockHolders(db.name);
      fnPid = (await service.pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
      await drizzleMigrate(service.pool, folder);
    }, optionsFor(service, folder));

    expect(await advisoryLockHolders(db.name)).toEqual([]);
    expect(holders).toHaveLength(1);
    expect(fnPid).toBeTypeOf("number");
    expect(fnPid).not.toBe(holders[0]);
    expect(await appliedWhens(service.pool)).toEqual([T0, T0 + 60_000]);
    const dedicated = await expectDedicatedClientDestroyed(watch);
    expect(backendPid(dedicated)).toBe(holders[0]);
    expect(watch.statementsOf(dedicated).at(-1)).toEqual(UNLOCK);
    expect(service.entries()).toMatchObject([
      { level: "info", msg: "applying migrations", migrations: ["0000_init", "0001_seed"] },
      { level: "info", msg: "migrations applied" },
    ]);

    // The next start finds both applied (created_at comes back from pg as a string): nothing to refuse or apply.
    const fn = vi.fn(() => drizzleMigrate(service.pool, folder));
    await migrate(fn, optionsFor(service, folder));
    expect(fn).toHaveBeenCalledOnce();
    expect(await appliedWhens(service.pool)).toEqual([T0, T0 + 60_000]);
    expect(service.entries().at(-1)).toMatchObject({ msg: "database schema is up to date" });
  });

  it("never runs two fns at once: the second instance waits for the lock and calls fn after the first", async () => {
    const db = await databases.create();
    const folder = await migrationsFolder([{ tag: "0000_init", when: T0 }]);
    const events: string[] = [];
    let running = 0;
    let mostAtOnce = 0;
    const first = instance(db.url);
    const second = instance(db.url, {
      onLine: (entry) => {
        if (entry.msg?.includes("waiting for the migration lock")) events.push("second waits for the lock");
      },
    });
    const migrator =
      (name: string, target: Instance, before: () => Promise<void> = () => Promise.resolve()) =>
      async () => {
        running += 1;
        mostAtOnce = Math.max(mostAtOnce, running);
        events.push(`${name} fn starts`);
        try {
          await before();
          await drizzleMigrate(target.pool, folder);
        } finally {
          running -= 1;
          events.push(`${name} fn ends`);
        }
      };

    let secondRun: Promise<void> | undefined;
    const firstFn = migrator("first", first, async () => {
      // The second instance starts only once the first holds the lock, and the first keeps holding it until the
      // second has found it taken.
      secondRun = migrate(migrator("second", second), optionsFor(second, folder));
      await vi.waitFor(() => expect(events).toContain("second waits for the lock"), { timeout: 10_000, interval: 20 });
    });
    await migrate(firstFn, optionsFor(first, folder)).finally(() => secondRun);
    await secondRun;

    expect(events).toEqual([
      "first fn starts",
      "second waits for the lock",
      "first fn ends",
      "second fn starts",
      "second fn ends",
    ]);
    expect(mostAtOnce).toBe(1);
    // Applied once: the second instance's migrator found it done.
    expect(await appliedWhens(first.pool)).toEqual([T0]);
    expect(await advisoryLockHolders(db.name)).toEqual([]);
  });

  it("names every unapplied entry older than the newest applied one and rejects without calling fn", async () => {
    const db = await databases.create();
    const service = instance(db.url);
    const deployed = [
      { tag: "0000_init", when: T0 },
      { tag: "0001_wishlist", when: T0 + 3_000 },
    ];
    const main = await migrationsFolder(deployed);
    await migrate(() => drizzleMigrate(service.pool, main), optionsFor(service, main));

    // Two branches' migrations, generated before 0001_wishlist, merged after it was deployed; 0004 is simply new.
    const merged = await migrationsFolder([
      ...deployed,
      { tag: "0002_returns", when: T0 + 1_000 },
      { tag: "0003_addresses", when: T0 + 2_000 },
      { tag: "0004_reviews", when: T0 + 4_000 },
    ]);
    const watch = watchReleases(service.pool);
    const fn = vi.fn(() => drizzleMigrate(service.pool, merged));

    const error = await rejectionOf(migrate(fn, optionsFor(service, merged)));

    expect(await advisoryLockHolders(db.name)).toEqual([]);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "migrations 0002_returns, 0003_addresses are older than the newest applied migration and were never applied; " +
        "regenerate them on top of main"
    );
    expect(fn).not.toHaveBeenCalled();
    expect(await appliedWhens(service.pool)).toEqual([T0, T0 + 3_000]);
    expect(watch.statementsOf(await expectDedicatedClientDestroyed(watch)).at(-1)).toEqual(UNLOCK);
  });

  it("accepts applied migrations the journal doesn't list: an older image after a rollback", async () => {
    const db = await databases.create();
    const service = instance(db.url);
    const newer = await migrationsFolder([
      { tag: "0000_init", when: T0 },
      { tag: "0001_wishlist", when: T0 + 3_000 },
    ]);
    await migrate(() => drizzleMigrate(service.pool, newer), optionsFor(service, newer));

    const older = await migrationsFolder([{ tag: "0000_init", when: T0 }]);
    const fn = vi.fn(() => drizzleMigrate(service.pool, older));
    await migrate(fn, optionsFor(service, older));

    expect(fn).toHaveBeenCalledOnce();
    expect(await appliedWhens(service.pool)).toEqual([T0, T0 + 3_000]);
  });

  it("fails after connectTimeoutMs when the database is unreachable", async () => {
    const folder = await migrationsFolder([{ tag: "0000_init", when: T0 }]);
    // Each attempt gives up after the pool's 1 s connection timeout at the latest.
    const service = instance(`postgres://postgres:postgres@127.0.0.1:${await closedPort()}/postgres`, {
      connectionTimeoutMs: 1_000,
    });
    const query = vi.spyOn(service.pool, "query");
    const fn = vi.fn(() => Promise.resolve());

    const started = Date.now();
    const error = await rejectionOf(migrate(fn, optionsFor(service, folder, { connectTimeoutMs: 2_500 })));
    const elapsed = Date.now() - started;

    expect(String(error)).toMatch(/ECONNREFUSED|connection timeout/);
    expect(elapsed).toBeGreaterThanOrEqual(2_500);
    // After the deadline it doesn't retry: at most one pause (1 s) and one attempt (1 s) started before it, plus
    // slack for slow refusals on Windows.
    expect(elapsed).toBeLessThan(2_500 + 6_000);
    expect(query.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(fn).not.toHaveBeenCalled();
    expect(service.entries().map((entry) => entry.msg)).toEqual(["waiting for the database to accept connections"]);
  });

  it("gives up after lockTimeoutMs while another instance holds the lock, without calling fn", async () => {
    const db = await databases.create();
    const folder = await migrationsFolder([{ tag: "0000_init", when: T0 }]);
    const other = new Client({ connectionString: db.url });
    await other.connect();
    try {
      await other.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [LOCK_NAME]);
      const service = instance(db.url);
      const watch = watchReleases(service.pool);
      const fn = vi.fn(() => Promise.resolve());

      const started = Date.now();
      const error = await rejectionOf(migrate(fn, optionsFor(service, folder, { lockTimeoutMs: 1_200 })));
      const elapsed = Date.now() - started;

      expect((error as Error).message).toBe(`gave up after 1200 ms waiting for the migration lock "${LOCK_NAME}"`);
      expect(elapsed).toBeGreaterThanOrEqual(1_200);
      expect(elapsed).toBeLessThan(1_200 + 3_000);
      expect(fn).not.toHaveBeenCalled();
      expect(service.entries()).toMatchObject([
        { msg: "another instance is migrating the database; waiting for the migration lock", lockName: LOCK_NAME },
      ]);
      // It never held the lock, so it has nothing to unlock; its client is destroyed all the same.
      expect(watch.statementsOf(await expectDedicatedClientDestroyed(watch))).not.toContainEqual(UNLOCK);
      expect(await advisoryLockHolders(db.name)).toHaveLength(1);
    } finally {
      await other.end();
    }
  });

  it("unlocks and destroys its client when fn throws, and rejects with fn's error", async () => {
    const db = await databases.create();
    const folder = await migrationsFolder([{ tag: "0000_init", when: T0 }]);
    const service = instance(db.url);
    const watch = watchReleases(service.pool);
    const failure = new Error('relation "0000_init" already exists');

    expect(await rejectionOf(migrate(() => Promise.reject(failure), optionsFor(service, folder)))).toBe(failure);

    expect(await advisoryLockHolders(db.name)).toEqual([]);
    expect(watch.statementsOf(await expectDedicatedClientDestroyed(watch)).at(-1)).toEqual(UNLOCK);
    // The next instance gets the lock straight away.
    await migrate(() => drizzleMigrate(service.pool, folder), optionsFor(service, folder));
    expect(service.entries().some((entry) => entry.msg?.includes("waiting for the migration lock"))).toBe(false);
  });

  it("refuses a pool of one connection, where fn would queue behind the lock forever", async () => {
    const db = await databases.create();
    const folder = await migrationsFolder([{ tag: "0000_init", when: T0 }]);
    const service = instance(db.url, { max: 1 });
    const fn = vi.fn(() => Promise.resolve());

    const error = await rejectionOf(migrate(fn, optionsFor(service, folder)));

    expect((error as Error).message).toBe(
      "migrate() needs a pool of at least 2 connections, and this one allows 1: one holds the migration lock while " +
        "fn() migrates on another"
    );
    expect(fn).not.toHaveBeenCalled();
    expect(service.pool.totalCount).toBe(0);
  });
});

describe("migrateOrExit", { timeout: 30_000 }, () => {
  it("logs fatal and exits 1 when migrate throws", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const db = await databases.create();
    const folder = await migrationsFolder([{ tag: "0000_init", when: T0 }]);
    const service = instance(db.url);
    const failure = new Error('relation "0000_init" already exists');

    await migrateOrExit(() => Promise.reject(failure), optionsFor(service, folder));

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(service.entries().at(-1)).toMatchObject({
      level: "fatal",
      msg: "database migration failed",
      err: { type: "Error", message: failure.message },
    });
  });

  it("returns without exiting when migrate succeeds", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const db = await databases.create();
    const folder = await migrationsFolder([{ tag: "0000_init", when: T0 }]);
    const service = instance(db.url);

    await migrateOrExit(() => drizzleMigrate(service.pool, folder), optionsFor(service, folder));

    expect(exit).not.toHaveBeenCalled();
    expect(service.entries().map((entry) => entry.level)).not.toContain("fatal");
    expect(await appliedWhens(service.pool)).toEqual([T0]);
  });
});
