import type { Db, Tx } from "../../lib/db.js";
import { Prisma } from "../../lib/db.js";

export interface Actor {
  id?: string | null;
  email?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}
export const SYSTEM_ACTOR: Actor = { email: "system" };

export class AuditService {
  constructor(private readonly db: Db) {}

  /** Never put secrets, card data or free-text PII in metadata. */
  async record(actor: Actor, action: string, entityType: string, entityId?: string | null, metadata?: Record<string, unknown>, tx?: Tx) {
    await (tx ?? this.db).auditLog.create({
      data: {
        actorId: actor.id ?? null,
        actorEmail: actor.email ?? null,
        action,
        entityType,
        entityId: entityId ?? null,
        metadata: (metadata ?? undefined) as Prisma.InputJsonValue | undefined,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent?.slice(0, 300) ?? null,
      },
    });
  }
}
