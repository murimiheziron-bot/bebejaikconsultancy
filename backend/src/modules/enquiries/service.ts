import type { Config } from "../../config/env.js";
import type { Db } from "../../lib/db.js";
import { inTx, Prisma } from "../../lib/db.js";
import { notFound } from "../../lib/errors.js";
import type { Actor, AuditService } from "../audit/audit.js";
import type { Outbox } from "../notifications/outbox.js";
import type { Templates } from "../notifications/templates.js";

export interface NewEnquiry {
  name: string;
  email: string;
  phone?: string | undefined;
  company?: string | undefined;
  service: string;
  message: string;
}

export class EnquiryService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly audit: AuditService,
    private readonly outbox: Outbox,
    private readonly templates: Templates,
  ) {}

  async submit(input: NewEnquiry) {
    const e = await inTx(this.db, async (tx) => {
      const created = await tx.enquiry.create({
        data: {
          name: input.name.trim(),
          email: input.email.trim().toLowerCase(),
          phone: input.phone?.trim() || null,
          company: input.company?.trim() || null,
          service: input.service.trim(),
          message: input.message.trim(),
          consentAt: new Date(),
        },
      });
      const t = this.templates.enquiryReceived(created);
      await this.outbox.enqueue(
        tx,
        this.config.ADMIN_NOTIFY_EMAILS.map((to) => ({ dedupeKey: `enquiry:${created.id}:${to}`, to, ...t })),
      );
      return created;
    });
    return e;
  }

  async list(q: { status?: string | undefined; q?: string | undefined; assignedToId?: string | undefined; followUpDue?: boolean | undefined; from?: Date | undefined; to?: Date | undefined; page: number; pageSize: number }) {
    const where: Prisma.EnquiryWhereInput = {
      ...(q.status ? { status: q.status as never } : {}),
      ...(q.assignedToId ? { assignedToId: q.assignedToId } : {}),
      ...(q.followUpDue ? { followUpAt: { lte: new Date() }, status: { in: ["NEW", "CONTACTED", "IN_PROGRESS"] } } : {}),
      ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } } : {}),
      ...(q.q
        ? { OR: [{ name: { contains: q.q, mode: "insensitive" } }, { email: { contains: q.q, mode: "insensitive" } }, { company: { contains: q.q, mode: "insensitive" } }, { message: { contains: q.q, mode: "insensitive" } }] }
        : {}),
    };
    const [data, total] = await Promise.all([
      this.db.enquiry.findMany({ where, orderBy: { createdAt: "desc" }, skip: (q.page - 1) * q.pageSize, take: q.pageSize, include: { assignedTo: { select: { id: true, name: true } } } }),
      this.db.enquiry.count({ where }),
    ]);
    return { data, total };
  }

  async get(id: string) {
    const e = await this.db.enquiry.findUnique({
      where: { id },
      include: { notes: { orderBy: { createdAt: "asc" }, include: { author: { select: { id: true, name: true } } } }, assignedTo: { select: { id: true, name: true } }, customer: true },
    });
    if (!e) throw notFound("Enquiry");
    return e;
  }

  async update(id: string, patch: { status?: never | string; assignedToId?: string | null; followUpAt?: Date | null }, actor: Actor) {
    await this.get(id);
    const updated = await this.db.enquiry.update({
      where: { id },
      data: { ...(patch.status ? { status: patch.status as never } : {}), ...(patch.assignedToId !== undefined ? { assignedToId: patch.assignedToId } : {}), ...(patch.followUpAt !== undefined ? { followUpAt: patch.followUpAt } : {}) },
    });
    await this.audit.record(actor, "enquiry.updated", "Enquiry", id, { status: patch.status, assignedToId: patch.assignedToId });
    return updated;
  }

  async addNote(id: string, body: string, actor: Actor) {
    await this.get(id);
    const note = await this.db.enquiryNote.create({ data: { enquiryId: id, authorId: actor.id ?? null, body } });
    await this.audit.record(actor, "enquiry.note_added", "Enquiry", id);
    return note;
  }

  /** Create (or reuse, by email) a customer from the enquiry and mark the enquiry CONVERTED. */
  async convertToCustomer(id: string, actor: Actor) {
    const e = await this.get(id);
    const customer = await inTx(this.db, async (tx) => {
      const c = await tx.customer.upsert({
        where: { email: e.email },
        update: { archivedAt: null },
        create: { name: e.name, email: e.email, phone: e.phone, company: e.company },
      });
      await tx.enquiry.update({ where: { id }, data: { customerId: c.id, status: "CONVERTED" } });
      await this.audit.record(actor, "enquiry.converted", "Enquiry", id, { customerId: c.id }, tx);
      return c;
    });
    return customer;
  }
}
