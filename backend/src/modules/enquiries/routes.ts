import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Container } from "../../container.js";
import { actorOf, typed } from "../../lib/route.js";
import { verifyTurnstile } from "../../lib/turnstile.js";
import { dateRangeQuery, pageQuery, paged } from "../../lib/pagination.js";

const status = z.enum(["NEW", "CONTACTED", "IN_PROGRESS", "CONVERTED", "CLOSED", "SPAM"]);

export async function enquiryRoutes(app: FastifyInstance, c: Container) {
  const r = typed(app);
  const security = [{ cookieAuth: [] }];

  // ---- public ----
  r.post(
    "/v1/enquiries",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 hour" } },
      schema: {
        tags: ["Enquiries (public)"],
        summary: "Submit a website enquiry",
        body: z.object({
          name: z.string().trim().min(2).max(120),
          email: z.string().trim().email().max(254),
          phone: z.string().trim().max(30).optional(),
          company: z.string().trim().max(160).optional(),
          service: z.string().trim().min(1).max(120),
          message: z.string().trim().min(10).max(4000),
          consent: z.literal(true, { error: "Consent to data processing is required" }),
          website: z.string().max(200).optional(), // honeypot: real users never fill this
          turnstileToken: z.string().max(2048).optional(),
        }),
        response: { 201: z.object({ received: z.literal(true) }) },
      },
    },
    async (req, reply) => {
      if (req.body.website) return reply.code(201).send({ received: true }); // silently drop bots
      await verifyTurnstile(c.config.TURNSTILE_SECRET_KEY, req.body.turnstileToken, req.ip);
      await c.enquiries.submit(req.body);
      return reply.code(201).send({ received: true });
    },
  );

  // ---- admin ----
  r.get(
    "/v1/admin/enquiries",
    {
      preHandler: c.guard("enquiry:read"),
      schema: {
        tags: ["Enquiries"],
        security,
        summary: "List enquiries",
        querystring: pageQuery.extend(dateRangeQuery.shape).extend({
          status: status.optional(),
          q: z.string().trim().max(100).optional(),
          assignedToId: z.string().uuid().optional(),
          followUpDue: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
        }),
      },
    },
    async (req) => {
      const { data, total } = await c.enquiries.list(req.query);
      return paged(data, total, req.query);
    },
  );

  r.get("/v1/admin/enquiries/:id", { preHandler: c.guard("enquiry:read"), schema: { tags: ["Enquiries"], security, summary: "Enquiry detail with notes", params: z.object({ id: z.string().uuid() }) } }, async (req) => c.enquiries.get(req.params.id));

  r.patch(
    "/v1/admin/enquiries/:id",
    {
      preHandler: c.guard("enquiry:write"),
      schema: { tags: ["Enquiries"], security, summary: "Update status, assignee or follow-up date", params: z.object({ id: z.string().uuid() }), body: z.object({ status: status.optional(), assignedToId: z.string().uuid().nullable().optional(), followUpAt: z.coerce.date().nullable().optional() }) },
    },
    async (req) => c.enquiries.update(req.params.id, req.body, actorOf(req)),
  );

  r.post(
    "/v1/admin/enquiries/:id/notes",
    { preHandler: c.guard("enquiry:write"), schema: { tags: ["Enquiries"], security, summary: "Add a follow-up note", params: z.object({ id: z.string().uuid() }), body: z.object({ body: z.string().trim().min(1).max(4000) }) } },
    async (req, reply) => reply.code(201).send(await c.enquiries.addNote(req.params.id, req.body.body, actorOf(req))),
  );

  r.post(
    "/v1/admin/enquiries/:id/convert",
    { preHandler: c.guard("customer:write"), schema: { tags: ["Enquiries"], security, summary: "Convert an enquiry into a customer", params: z.object({ id: z.string().uuid() }) } },
    async (req) => c.enquiries.convertToCustomer(req.params.id, actorOf(req)),
  );
}
