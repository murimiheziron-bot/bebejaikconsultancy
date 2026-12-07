import "@fastify/cookie";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { Actor } from "../modules/audit/audit.js";
import type { AdminRole } from "../generated/prisma/enums.js";

export interface AdminPrincipal {
  id: string;
  email: string;
  name: string;
  role: AdminRole;
  sessionId: string;
}

declare module "fastify" {
  interface FastifyRequest {
    admin: AdminPrincipal | null;
  }
}

export const typed = (app: FastifyInstance) => app.withTypeProvider<ZodTypeProvider>();

export const actorOf = (req: FastifyRequest): Actor => ({
  id: req.admin?.id ?? null,
  email: req.admin?.email ?? null,
  ip: req.ip,
  userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
});

export const mustAdmin = (req: FastifyRequest): AdminPrincipal => {
  if (!req.admin) throw new Error("guard missing on route"); // programming error, not a client error
  return req.admin;
};
