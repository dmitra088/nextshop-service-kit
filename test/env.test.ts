import { describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { EnvError, loadEnv, parseEnv } from "../src/index.js";

const schema = z.object({
  PORT: z.coerce.number().int().default(4001),
  DATABASE_URL: z.string().startsWith("postgres://"),
  SECRET: z.string().min(32),
});

describe("parseEnv", () => {
  it("returns parsed values with defaults and coercion", () => {
    expect(parseEnv(schema, { DATABASE_URL: "postgres://x", SECRET: "s".repeat(32), PORT: "4100" })).toEqual({
      PORT: 4100,
      DATABASE_URL: "postgres://x",
      SECRET: "s".repeat(32),
    });
  });

  it("lists every bad variable on its own line without echoing values", () => {
    const secret = "too-short-secret-value";
    let caught: unknown;
    try {
      parseEnv(schema, { DATABASE_URL: "mysql://nope", SECRET: secret });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EnvError);
    const error = caught as EnvError;
    expect(error.issues).toHaveLength(2);
    expect(error.issues[0]).toMatch(/^DATABASE_URL: /);
    expect(error.issues[1]).toMatch(/^SECRET: /);
    expect(error.message).not.toContain(secret);
  });

  it("says plainly when a variable is missing", () => {
    expect(() => parseEnv(schema, { SECRET: "s".repeat(32) })).toThrow("DATABASE_URL: is required but not set");
  });
});

describe("loadEnv", () => {
  it("prints the problems and exits with code 1", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exit");
    });
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(() => loadEnv(schema, {})).toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);
    expect(String(write.mock.calls[0]?.[0])).toContain("Invalid environment variables:\n  - DATABASE_URL");
    exit.mockRestore();
    write.mockRestore();
  });
});
