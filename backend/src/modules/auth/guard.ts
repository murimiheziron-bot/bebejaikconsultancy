import type { FastifyRequest } from "fastify";
import type { Config } from "../../config/env.js";
import { AppError, forbidden, unauthorized } from "../../lib/errors.js";
import type { AuthService } from "./service.js";
import { can, type Permission } from "./rbac.js";

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Cookie-session authentication + RBAC.
 * CSRF defence: SameSite cookie + strict Origin allow-list on every state-changing request.
 */
export function createGuard(config: Config, auth: AuthService) {
  const adminOrigins = new Set([new URL(config.ADMIN_APP_URL).origin, ...config.EXTRA_CORS_ORIGINS.map((o) => new URL(o).origin)]);
  return (perm?: Permission) =>
    async (req: FastifyRequest) => {
      const token = req.cookies[config.SESSION_COOKIE_NAME];
      if (!token) throw unauthorized();
      if (!SAFE.has(req.method)) {
        const origin = req.headers.origin;
        if (!origin || !adminOrigins.has(origin)) throw new AppError(403, "BAD_ORIGIN", "Request origin is not allowed");
      }
      const principal = await auth.validateSession(token);
      if (!principal) throw unauthorized("Session expired, please sign in again");
      req.admin = principal;
      if (perm && !can(principal.role, perm)) throw forbidden();
    };
}
export type Guard = ReturnType<typeof createGuard>;
