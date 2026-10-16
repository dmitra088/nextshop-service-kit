import type * as z from "zod";

/** Thrown by {@link parseEnv}. The message lists every bad variable on its own line, and never includes a value. */
export class EnvError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid environment variables:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`);
    this.name = "EnvError";
    this.issues = issues;
  }
}

/** One readable line per zod issue, such as `DATABASE_URL: is required but not set`. */
export function formatEnvIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const name = issue.path.length > 0 ? issue.path.map(String).join(".") : "(environment)";
    const missing = issue.code === "invalid_type" && issue.message.endsWith("received undefined");
    return `${name}: ${missing ? "is required but not set" : issue.message}`;
  });
}

/** Validates `source` (default `process.env`) against a zod schema. Returns the parsed values or throws {@link EnvError}. */
export function parseEnv<S extends z.ZodType>(
  schema: S,
  source: Record<string, string | undefined> = process.env
): z.output<S> {
  const result = schema.safeParse(source);
  if (!result.success) throw new EnvError(formatEnvIssues(result.error));
  return result.data;
}

/**
 * Validates the environment once at startup. On failure it prints the list of bad variables to stderr and exits with
 * code 1, so a misconfigured container fails fast instead of half-working.
 */
export function loadEnv<S extends z.ZodType>(
  schema: S,
  source: Record<string, string | undefined> = process.env
): z.output<S> {
  try {
    return parseEnv(schema, source);
  } catch (error) {
    if (!(error instanceof EnvError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
