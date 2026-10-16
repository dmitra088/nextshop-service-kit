import { Pool } from "pg";
import type { Logger } from "pino";

export type CreatePoolOptions = {
  /** Maximum open connections. Default 5: the production box caps Postgres at 40 connections for every service. */
  max?: number;
  /** Server-side `statement_timeout` for every query, in milliseconds. Default 10 000. */
  statementTimeoutMs?: number;
  /** Close a connection after it has been idle this long. Default 30 000 ms. */
  idleTimeoutMs?: number;
  /** Give up connecting after this long. Default 5 000 ms. */
  connectionTimeoutMs?: number;
  /** Shows up in `pg_stat_activity`. */
  applicationName?: string;
  /** Where to report errors on idle connections (for example when Postgres restarts). Defaults to console.error. */
  logger?: Pick<Logger, "error">;
};

/** A pg Pool with sane limits and a statement timeout, so one slow query can't hold a connection forever. */
export function createPool(databaseUrl: string, options: CreatePoolOptions = {}): Pool {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: options.max ?? 5,
    statement_timeout: options.statementTimeoutMs ?? 10_000,
    idleTimeoutMillis: options.idleTimeoutMs ?? 30_000,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
    application_name: options.applicationName,
  });

  // An idle client emits 'error' when its connection drops. Without a listener that event would crash the process; the
  // pool discards the broken client and the next query opens a new connection.
  pool.on("error", (error) => {
    if (options.logger) options.logger.error({ err: error }, "idle database connection failed");
    else console.error("idle database connection failed", error);
  });

  return pool;
}
