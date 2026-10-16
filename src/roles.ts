// Better Auth's admin plugin stores roles as one comma-separated string ("admin,user"), so compare role by role rather
// than with `role === "admin"`. auth-service passes the same list to admin({ adminRoles }); web-kit's auth/roles mirrors
// this file for the zones.

export const ADMIN_ROLES = ["admin"] as const;

export type AdminRole = (typeof ADMIN_ROLES)[number];

/** True when any of the comma-separated roles is an admin role. Whitespace around each role is ignored. */
export function hasAdminRole(role: string | null | undefined): boolean {
  if (!role) return false;
  return role
    .split(",")
    .map((part) => part.trim())
    .some((part) => (ADMIN_ROLES as readonly string[]).includes(part));
}
