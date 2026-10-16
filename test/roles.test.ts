import { describe, expect, it } from "vitest";
import { ADMIN_ROLES, hasAdminRole } from "../src/index.js";

describe("hasAdminRole", () => {
  it("knows the admin role", () => {
    expect(ADMIN_ROLES).toEqual(["admin"]);
    expect(hasAdminRole("admin")).toBe(true);
  });

  it("finds admin in a comma-separated role list, ignoring whitespace", () => {
    expect(hasAdminRole("user,admin")).toBe(true);
    expect(hasAdminRole("admin,user")).toBe(true);
    expect(hasAdminRole(" user , admin ")).toBe(true);
  });

  it("refuses everything else", () => {
    for (const role of [null, undefined, "", "user", "user,support", "administrator", "Admin", "admins", "superadmin", ","]) {
      expect(hasAdminRole(role)).toBe(false);
    }
  });
});
