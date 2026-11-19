import { randomBytes } from "node:crypto";
import { Client } from "pg";

/**
 * The superuser connection the tests create their databases through: the dev container that `npm run gateway:up`
 * starts, unless TEST_DATABASE_ADMIN_URL points elsewhere (CI sets it to the job's service container).
 */
export const ADMIN_URL =
  process.env.TEST_DATABASE_ADMIN_URL || "postgres://postgres:postgres@127.0.0.1:55432/postgres";

export type TestDatabase = { name: string; url: string };

export type TestDatabases = {
  /** The admin connection, for questions about the whole server (pg_locks, pg_stat_activity, pg_database). */
  admin: Client;
  /** A new, empty database that belongs to this run. */
  create(): Promise<TestDatabase>;
  /** Drops this run's databases, then closes the admin connection. */
  dropAll(): Promise<void>;
};

/** The URL without its password, for error messages. */
function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = "***";
    return parsed.toString();
  } catch {
    return "(TEST_DATABASE_ADMIN_URL is not a valid URL)";
  }
}

// An AggregateError (IPv4 and IPv6 both refused) has an empty message; its members say what happened.
const reasonOf = (error: unknown): string =>
  error instanceof AggregateError && error.errors.length > 0
    ? error.errors.map(reasonOf).join("; ")
    : error instanceof Error
      ? error.message || error.name
      : String(error);

/**
 * Connects to the admin database and hands out throwaway databases named `service_kit_test_<run id>_<n>`. When
 * Postgres can't be reached it fails and says how to start it: these tests never skip.
 */
export async function testDatabases(): Promise<TestDatabases> {
  const admin = new Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 5_000 });
  try {
    await admin.connect();
  } catch (error) {
    throw new Error(
      `Can't connect to the test Postgres at ${displayUrl(ADMIN_URL)} (${reasonOf(error)}). Start it with ` +
        "`npm run gateway:up` from the workspace root, or point TEST_DATABASE_ADMIN_URL at a Postgres 17 superuser.",
      { cause: error }
    );
  }

  // The dev container also holds the real dev databases (auth_db, catalog_db, order_db). Everything here is limited to
  // names that start with this run's prefix, so nothing else is ever touched.
  const prefix = `service_kit_test_${randomBytes(4).toString("hex")}_`;
  let count = 0;

  return {
    admin,
    async create() {
      count += 1;
      const name = `${prefix}${count}`;
      await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)}`);
      const url = new URL(ADMIN_URL);
      url.pathname = `/${name}`;
      return { name, url: url.toString() };
    },
    async dropAll() {
      try {
        // starts_with, not LIKE: in a LIKE pattern "_" matches any character.
        const { rows } = await admin.query<{ datname: string }>(
          "SELECT datname FROM pg_database WHERE starts_with(datname, $1)",
          [prefix]
        );
        for (const { datname } of rows) {
          // FORCE ends any session a failed test left behind.
          await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(datname)} WITH (FORCE)`);
        }
      } finally {
        await admin.end();
      }
    },
  };
}
