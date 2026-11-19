import { DatabaseError } from "pg";
import { expect } from "vitest";

/** Bound values a failed query carries. Neither may reach a log line or a response body. */
export const EMAIL = "priya@example.com";
export const PHONE = "+1 415 555 0123";

export const SQL = 'insert into "addresses" ("user_id", "email", "phone") values ($1, $2, $3)';
export const PARAMS = ["u1", EMAIL, PHONE];

/**
 * drizzle-orm 0.45's DrizzleQueryError, reproduced because service-kit doesn't depend on drizzle-orm: the message
 * carries the bound values, `name` stays "Error", and the driver's error is on `cause`.
 */
export class DrizzleQueryError extends Error {
  query: string;
  params: unknown[];

  constructor(query: string, params: string[], cause?: Error) {
    super(`Failed query: ${query}\nparams: ${params.join(",")}`);
    this.query = query;
    this.params = params;
    this.cause = cause;
    Error.captureStackTrace(this, DrizzleQueryError);
  }
}

export type Sqlstate = "23505" | "23503" | "23514" | "40P01" | "40001" | "55P03" | "57014" | "22P02";

type PgFields = Partial<Pick<DatabaseError, "constraint" | "detail" | "hint">>;

/** Postgres' own wording for each SQLSTATE the tests use. Like the real thing, several quote the row or the values. */
export const PG_ERRORS: Record<Sqlstate, PgFields & { message: string }> = {
  "23505": {
    message: 'duplicate key value violates unique constraint "addresses_dedupe_unique"',
    constraint: "addresses_dedupe_unique",
    detail: `Key (user_id, email, phone)=(u1, ${EMAIL}, ${PHONE}) already exists.`,
  },
  "23503": {
    message: 'insert or update on table "addresses" violates foreign key constraint "addresses_user_id_fk"',
    constraint: "addresses_user_id_fk",
    detail: 'Key (user_id)=(u1) is not present in table "users".',
  },
  "23514": {
    message: 'new row for relation "addresses" violates check constraint "addresses_phone_check"',
    constraint: "addresses_phone_check",
    detail: `Failing row contains (u1, ${EMAIL}, ${PHONE}).`,
  },
  "40P01": {
    message: "deadlock detected",
    detail: "Process 4242 waits for ShareLock on transaction 777; blocked by process 4243.",
    hint: "See server log for query details.",
  },
  "40001": { message: "could not serialize access due to concurrent update" },
  "55P03": { message: 'could not obtain lock on row in relation "addresses"' },
  "57014": { message: "canceling statement due to statement timeout" },
  // Not one the API names. Its message quotes the value, as Postgres' does.
  "22P02": { message: `invalid input syntax for type uuid: "${EMAIL}"` },
};

/** A pg DatabaseError as the driver builds it from Postgres' error fields. */
export function pgError(code: Sqlstate, fields: PgFields = {}): DatabaseError {
  const { message, ...known } = PG_ERRORS[code];
  return Object.assign(new DatabaseError(message, 200, "error"), { severity: "ERROR", code, ...known, ...fields });
}

/** A query that failed with `code`, the way drizzle-orm hands it to a route. */
export const failedQuery = (code: Sqlstate, fields: PgFields = {}) =>
  new DrizzleQueryError(SQL, PARAMS, pgError(code, fields));

/** The bound values and Postgres' own text for `code`: what a failed query carries besides its SQL. */
export function secretsOf(code: Sqlstate): string[] {
  const { message, detail, hint } = PG_ERRORS[code];
  return [EMAIL, PHONE, "params:", message, detail, hint].filter((text) => text !== undefined);
}

/** Fails if any of `secrets` appears in `json`. JSON escapes quotes, so each is looked for in its escaped form. */
export function expectNoneOf(json: string, secrets: readonly string[]) {
  for (const secret of secrets) expect(json).not.toContain(JSON.stringify(secret).slice(1, -1));
}
