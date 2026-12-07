import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Container } from "../../container.js";
import { actorOf, mustAdmin, typed } from "../../lib/route.js";
import { publicUser } from "./service.js";

const password = z.string().min(12, "Use at least 12 characters").max(128);

export async function authRoutes(app: FastifyInstance, c: Container) {
  const r = typed(app);
  const { config } = c;
  const cookieOpts = {
    httpOnly: true,
    secure: config.isProd || config.COOKIE_SAMESITE === "none",
    sameSite: config.COOKIE_SAMESITE,
    path: "/",
    domain: config.COOKIE_DOMAIN,
    maxAge: config.SESSION_ABSOLUTE_HOURS * 3600,
  } as const;

  r.post(
    "/v1/auth/login",
    {
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
      schema: { tags: ["Auth"], summary: "Sign in (sets an httpOnly session cookie)", body: z.object({ email: z.string().email().max(254), password: z.string().min(1).max(128) }) },
    },
    async (req, reply) => {
      const { token, user } = await c.auth.login(req.body.email, req.body.password, actorOf(req));
      reply.setCookie(config.SESSION_COOKIE_NAME, token, cookieOpts);
      return { user: publicUser(user) };
    },
  );

  r.post("/v1/auth/logout", { schema: { tags: ["Auth"], summary: "Sign out" } }, async (req, reply) => {
    const token = req.cookies[config.SESSION_COOKIE_NAME];
    if (token) await c.auth.logout(token, actorOf(req));
    reply.clearCookie(config.SESSION_COOKIE_NAME, { path: "/", domain: config.COOKIE_DOMAIN });
    return reply.code(204).send();
  });

  r.get("/v1/auth/me", { preHandler: c.guard(), schema: { tags: ["Auth"], summary: "Current admin", security: [{ cookieAuth: [] }] } }, async (req) => ({
    user: publicUser(mustAdmin(req)),
  }));

  r.post(
    "/v1/auth/change-password",
    { preHandler: c.guard(), schema: { tags: ["Auth"], summary: "Change own password", security: [{ cookieAuth: [] }], body: z.object({ currentPassword: z.string().max(128), newPassword: password }) } },
    async (req, reply) => {
      const me = mustAdmin(req);
      await c.auth.changePassword(me.id, me.sessionId, req.body.currentPassword, req.body.newPassword, actorOf(req));
      return reply.code(204).send();
    },
  );

  r.post(
    "/v1/auth/forgot-password",
    { config: { rateLimit: { max: 5, timeWindow: "1 hour" } }, schema: { tags: ["Auth"], summary: "Request a password reset email", body: z.object({ email: z.string().email().max(254) }) } },
    async (req, reply) => {
      await c.auth.forgotPassword(req.body.email, actorOf(req));
      return reply.code(202).send({ message: "If that account exists, a reset link has been sent." });
    },
  );

  r.post(
    "/v1/auth/set-password",
    { config: { rateLimit: { max: 10, timeWindow: "1 hour" } }, schema: { tags: ["Auth"], summary: "Set password using an invite or reset token", body: z.object({ token: z.string().min(20).max(200), password }) } },
    async (req, reply) => {
      await c.auth.setPassword(req.body.token, req.body.password, actorOf(req));
      return reply.code(204).send();
    },
  );
}
