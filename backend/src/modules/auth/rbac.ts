import type { AdminRole } from "../../generated/prisma/enums.js";

export const PERMISSIONS = [
  "enquiry:read", "enquiry:write",
  "customer:read", "customer:write",
  "invoice:read", "invoice:write", "invoice:issue",
  "payment:read", "payment:manage",
  "report:read", "report:export",
  "user:manage", "audit:read", "system:read",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const without = (...p: Permission[]) => PERMISSIONS.filter((x) => !p.includes(x));

export const ROLE_PERMISSIONS: Record<AdminRole, readonly Permission[]> = {
  SUPER_ADMIN: PERMISSIONS,
  ADMIN: without("user:manage"),
  ACCOUNTANT: ["customer:read", "invoice:read", "invoice:write", "invoice:issue", "payment:read", "payment:manage", "report:read", "report:export"],
  STAFF: ["enquiry:read", "enquiry:write", "customer:read", "customer:write", "invoice:read"],
};

export const can = (role: AdminRole, perm: Permission) => ROLE_PERMISSIONS[role].includes(perm);
