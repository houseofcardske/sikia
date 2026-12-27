import type { FastifyInstance } from "fastify";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "./db.js";
import { requireAuth, currentUser } from "./auth/guard.js";

const emptyOr = <T extends z.ZodTypeAny>(inner: T) => z.union([z.literal(""), inner]);

const fields = {
  name: z.string().trim().min(1, "Enter the customer's name.").max(100),
  company: z.string().trim().max(100).optional(),
  phone: z.string().trim().max(30).optional(),
  email: emptyOr(z.string().trim().email("That email address does not look right.").max(120)).optional(),
};
const createBody = z.object(fields);
const editBody = z.object({ ...fields, name: fields.name.optional() });

/** Empty text becomes "nothing"; missing stays missing so edits only change what was sent. */
const clean = (v: string | undefined) => (v === undefined ? undefined : v.trim() === "" ? null : v.trim());

export async function registerCustomerRoutes(app: FastifyInstance) {
  // Search and list. Any signed-in user.
  app.get("/customers", { preHandler: requireAuth() }, async (req) => {
    const { tenantId } = currentUser(req);
    const q = String((req.query as { q?: string }).q ?? "").trim().slice(0, 100);
    const where: Prisma.ContactWhereInput = {
      tenantId,
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: "insensitive" } },
              { company: { contains: q, mode: "insensitive" } },
              { email: { contains: q, mode: "insensitive" } },
              { phone: { contains: q } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.contact.findMany({
        where,
        orderBy: { name: "asc" },
        take: 60,
        include: {
          _count: { select: { conversations: true } },
          conversations: { orderBy: { openedAt: "desc" }, take: 1, select: { channel: true, openedAt: true } },
        },
      }),
      prisma.contact.count({ where }),
    ]);
    return {
      total,
      customers: rows.map((c) => ({
        id: c.id,
        name: c.name,
        company: c.company,
        phone: c.phone,
        email: c.email,
        conversationCount: c._count.conversations,
        lastChannel: c.conversations[0]?.channel ?? null,
        lastContactAt: c.conversations[0]?.openedAt.toISOString() ?? null,
      })),
    };
  });

  // One customer with everything about them, newest first.
  app.get("/customers/:id", { preHandler: requireAuth() }, async (req, reply) => {
    const { tenantId } = currentUser(req);
    const { id } = req.params as { id: string };
    const c = await prisma.contact.findFirst({
      where: { id, tenantId },
      include: {
        conversations: {
          orderBy: { openedAt: "desc" },
          take: 30,
          include: {
            agent: { select: { name: true } },
            messages: { orderBy: { createdAt: "asc" } },
            calls: true,
          },
        },
        deals: { orderBy: { createdAt: "desc" } },
        payments: { orderBy: { receivedAt: "desc" } },
      },
    });
    if (!c) return reply.code(404).send({ error: "Customer not found." });
    return {
      customer: {
        id: c.id,
        name: c.name,
        company: c.company,
        phone: c.phone,
        email: c.email,
        createdAt: c.createdAt.toISOString(),
      },
      conversations: c.conversations.map((v) => ({
        id: v.id,
        channel: v.channel,
        status: v.status,
        subject: v.subject,
        disposition: v.disposition,
        openedAt: v.openedAt.toISOString(),
        agentName: v.agent?.name ?? null,
        calls: v.calls.map((k) => ({
          id: k.id,
          direction: k.direction,
          answered: k.answered,
          talkSecs: k.talkSecs,
          startedAt: k.startedAt.toISOString(),
        })),
        messages: v.messages.map((m) => ({
          id: m.id,
          direction: m.direction,
          body: m.body,
          createdAt: m.createdAt.toISOString(),
        })),
      })),
      deals: c.deals.map((d) => ({ id: d.id, title: d.title, valueKes: d.valueKes, stage: d.stage })),
      payments: c.payments.map((p) => ({
        id: p.id,
        amountKes: p.amountKes,
        mpesaCode: p.mpesaCode,
        receivedAt: p.receivedAt.toISOString(),
      })),
    };
  });

  // Add a customer.
  app.post("/customers", { preHandler: requireAuth() }, async (req, reply) => {
    const user = currentUser(req);
    const parsed = createBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "Check the details." });
    const b = parsed.data;
    const made = await prisma.contact.create({
      data: {
        tenantId: user.tenantId,
        name: b.name,
        company: clean(b.company) ?? null,
        phone: clean(b.phone) ?? null,
        email: clean(b.email) ?? null,
        tags: [],
      },
    });
    await prisma.eventLog.create({
      data: { tenantId: user.tenantId, actorId: user.id, action: "customer.created", entity: "Contact", entityId: made.id },
    });
    return { id: made.id };
  });

  // Change a customer's details.
  app.patch("/customers/:id", { preHandler: requireAuth() }, async (req, reply) => {
    const user = currentUser(req);
    const { id } = req.params as { id: string };
    const parsed = editBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "Check the details." });
    const found = await prisma.contact.findFirst({ where: { id, tenantId: user.tenantId } });
    if (!found) return reply.code(404).send({ error: "Customer not found." });
    const b = parsed.data;
    await prisma.contact.update({
      where: { id },
      data: {
        ...(b.name !== undefined ? { name: b.name } : {}),
        ...(b.company !== undefined ? { company: clean(b.company) } : {}),
        ...(b.phone !== undefined ? { phone: clean(b.phone) } : {}),
        ...(b.email !== undefined ? { email: clean(b.email) } : {}),
      },
    });
    await prisma.eventLog.create({
      data: { tenantId: user.tenantId, actorId: user.id, action: "customer.updated", entity: "Contact", entityId: id },
    });
    return { ok: true };
  });
}
