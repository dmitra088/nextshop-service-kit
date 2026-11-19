import { describe, expect, it } from "vitest";
import { maskEmail } from "../src/index.js";

// The same cases as auth-service's own maskEmail tests (test/allowlist.test.ts), which keeps its copy until its bump.
describe("maskEmail", () => {
  it("keeps just enough to recognise an address in logs", () => {
    expect(maskEmail("priya@example.com")).toBe("pr***@example.com");
    expect(maskEmail("p@example.com")).toBe("p***@example.com");
    expect(maskEmail(undefined)).toBe("(none)");
    expect(maskEmail("not-an-email")).toBe("***");
  });
});
