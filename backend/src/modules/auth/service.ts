import type { Config } from "../../config/env.js";
import type { Db } from "../../lib/db.js";
import { inTx } from "../../lib/db.js";
import { AppError } from "../../lib/errors.js";
import { randomToken, sha256Hex } from "../../lib/crypto.js";
import type { AdminRole, TokenPurpose } from "../../generated/prisma/enums.js";
import type { Actor, AuditService } from "../audit/audit.js";
import type { Outbox } from "../notifications/outbox.js";
import type { Templates } from "../notifications/templates.js";
import type { AdminPrincipal } from "../../lib/route.js";
import { hashPassword, verifyPassword } from "./passwords.js";
import { ROLE_PERMISSIONS } from "./rbac.js";

const MAX_FAILED = 5;
const LOCK_MS = 15 * 60 * 1000;
const TOKEN_TTL: Record<TokenPurpose, number> = { INVITE: 72 * 3600_000, PASSWORD_RESET: 3600_000 };

export const publicUser = (u: { id: string; email: string; name: string; role: AdminRole }) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  permissions: ROLE_PERMISSIONS[u.role],
});

export class AuthService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly audit: AuditService,
    private readonly outbox: Outbox,
    private readonly templates: Templates,
  ) {}

  async login(email: string, password: string, actor: Actor) {
    const user = await this.db.adminUser.findUnique({ where: { email: email.toLowerCase() } });
    const now = new Date();
    const locked = !!user?.lockedUntil && user.lockedUntil > now;
    const ok = await verifyPassword(user?.passwordHash ?? null, password);
    if (!user || !user.isActive || locked || !ok) {
      if (user && user.isActive && !locked && !ok) {
        const updated = await this.db.adminUser.update({ where: { id: user.id }, data: { failedLogins: { increment: 1 } } });
        if (updated.failedLogins >= MAX_FAILED) {
          await this.db.adminUser.update({ where: { id: user.id }, data: { lockedUntil: new Date(Date.now() + LOCK_MS), failedLogins: 0 } });
        }
      }
      await this.audit.record({ ...actor, email: email.toLowerCase() }, "auth.login_failed", "AdminUser", user?.id ?? null);
      throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password, or the account is temporarily locked");
    }
    await this.db.adminUser.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: null, lastLoginAt: now } });
    const token = randomToken();
    await this.db.session.create({
      data: {
        adminUserId: user.id,
        tokenHash: sha256Hex(token),
        expiresAt: new Date(Date.now() + this.config.SESSION_ABSOLUTE_HOURS * 3600_000),
        ip: actor.ip ?? null,
        userAgent: actor.userAgent?.slice(0, 300) ?? null,
      },
    });
    await this.audit.record({ ...actor, id: user.id, email: user.email }, "auth.login", "AdminUser", user.id);
    return { token, user };
  }

  async validateSession(token: string): Promise<AdminPrincipal | null> {
    const s = await this.db.session.findUnique({ where: { tokenHash: sha256Hex(token) }, include: { adminUser: true } });
    if (!s) return null;
    const now = Date.now();
    const idleMs = this.config.SESSION_IDLE_MINUTES * 60_000;
    if (s.expiresAt.getTime() <= now || s.lastSeenAt.getTime() + idleMs <= now || !s.adminUser.isActive) {
      await this.db.session.deleteMany({ where: { id: s.id } });
      return null;
    }
    if (now - s.lastSeenAt.getTime() > 60_000) {
      await this.db.session.update({ where: { id: s.id }, data: { lastSeenAt: new Date() } });
    }
    const u = s.adminUser;
    return { id: u.id, email: u.email, name: u.name, role: u.role, sessionId: s.id };
  }

  async logout(token: string, actor: Actor) {
    await this.db.session.deleteMany({ where: { tokenHash: sha256Hex(token) } });
    await this.audit.record(actor, "auth.logout", "AdminUser", actor.id ?? null);
  }

  async changePassword(userId: string, sessionId: string, current: string, next: string, actor: Actor) {
    const user = await this.db.adminUser.findUniqueOrThrow({ where: { id: userId } });
    if (!(await verifyPassword(user.passwordHash, current))) throw new AppError(400, "WRONG_PASSWORD", "Current password is incorrect");
    const passwordHash = await hashPassword(next);
    await inTx(this.db, async (tx) => {
      await tx.adminUser.update({ where: { id: userId }, data: { passwordHash } });
      await tx.session.deleteMany({ where: { adminUserId: userId, id: { not: sessionId } } });
      await this.audit.record(actor, "auth.password_changed", "AdminUser", userId, undefined, tx);
    });
  }

  /** Creates a one-time token and returns the raw value (only its hash is stored). */
  async issueToken(userId: string, purpose: TokenPurpose): Promise<string> {
    const raw = randomToken();
    await this.db.authToken.create({
      data: { adminUserId: userId, purpose, tokenHash: sha256Hex(raw), expiresAt: new Date(Date.now() + TOKEN_TTL[purpose]) },
    });
    return raw;
  }

  setPasswordLink = (raw: string) => `${this.config.ADMIN_APP_URL.replace(/\/$/, "")}/set-password?token=${encodeURIComponent(raw)}`;

  async sendInvite(user: { id: string; name: string; email: string }) {
    const raw = await this.issueToken(user.id, "INVITE");
    const t = this.templates.adminInvite({ name: user.name, link: this.setPasswordLink(raw) });
    await this.outbox.enqueue(this.db, { to: user.email, ...t });
    return raw;
  }

  async forgotPassword(email: string, actor: Actor) {
    const user = await this.db.adminUser.findUnique({ where: { email: email.toLowerCase() } });
    if (!user || !user.isActive) return; // identical response either way: no account enumeration
    const raw = await this.issueToken(user.id, "PASSWORD_RESET");
    const t = this.templates.passwordReset({ name: user.name, link: this.setPasswordLink(raw) });
    await this.outbox.enqueue(this.db, { to: user.email, ...t });
    await this.audit.record({ ...actor, email: user.email }, "auth.password_reset_requested", "AdminUser", user.id);
  }

  async setPassword(rawToken: string, password: string, actor: Actor) {
    const tok = await this.db.authToken.findUnique({ where: { tokenHash: sha256Hex(rawToken) }, include: { adminUser: true } });
    if (!tok || tok.usedAt || tok.expiresAt <= new Date() || !tok.adminUser.isActive) {
      throw new AppError(400, "INVALID_TOKEN", "This link is invalid or has expired");
    }
    const passwordHash = await hashPassword(password);
    await inTx(this.db, async (tx) => {
      const claimed = await tx.authToken.updateMany({ where: { id: tok.id, usedAt: null }, data: { usedAt: new Date() } });
      if (claimed.count !== 1) throw new AppError(400, "INVALID_TOKEN", "This link is invalid or has expired");
      await tx.adminUser.update({ where: { id: tok.adminUserId }, data: { passwordHash, failedLogins: 0, lockedUntil: null } });
      await tx.authToken.updateMany({ where: { adminUserId: tok.adminUserId, usedAt: null }, data: { usedAt: new Date() } });
      await tx.session.deleteMany({ where: { adminUserId: tok.adminUserId } });
      await this.audit.record({ ...actor, id: tok.adminUserId, email: tok.adminUser.email }, "auth.password_set", "AdminUser", tok.adminUserId, { purpose: tok.purpose }, tx);
    });
  }

  async revokeSessions(userId: string) {
    await this.db.session.deleteMany({ where: { adminUserId: userId } });
  }
}
