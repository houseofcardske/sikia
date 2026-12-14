import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "./db.js";
import { connectors } from "./connectors/registry.js";
import { requireAuth, currentUser, type AuthUser } from "./auth/guard.js";

const MAX_ATTEMPTS = 5;

type Target = { id: string; channel: string; subject?: string | null; contact: { email: string | null; phone: string | null } };

/** Where a message goes: email address for EMAIL, phone number for everything else. */
function addressFor(c: Target): string | null {
  return c.channel === "EMAIL" ? c.contact.email : c.contact.phone;
}

/**
 * Tries to send one saved message. The message is already in the database, so a
 * failure never loses it: it is marked FAILED and the outbox retries it later.
 */
async function deliver(messageId: string, convo: Target, body: string, attemptsSoFar: number) {
  const to = addressFor(convo);
  const connector = connectors.find((c) => c.channel === convo.channel);
  try {
    if (!to) throw new Error("This contact has no " + (convo.channel === "EMAIL" ? "email address" : "phone number"));
    if (!connector) throw new Error(convo.channel + " is not set up");
    const lastIn = await prisma.message.findFirst({
      where: { conversationId: convo.id, direction: "INBOUND", externalId: { not: null } },
      orderBy: { createdAt: "desc" },
      select: { externalId: true },
    });
    await connector.send(to, body, { subject: convo.subject ?? null, inReplyTo: lastIn?.externalId ?? null });
    return prisma.message.update({
      where: { id: messageId },
      data: { delivery: "SENT", attempts: attemptsSoFar + 1, nextAttemptAt: null },
    });
  } catch {
    const attempts = attemptsSoFar + 1;
    // No address means retrying cannot help, so stop straight away.
    const giveUp = !to || attempts >= MAX_ATTEMPTS;
    const waitMins = Math.pow(2, attempts);
    return prisma.message.update({
      where: { id: messageId },
      data: {
        delivery: "FAILED",
        attempts: giveUp ? MAX_ATTEMPTS : attempts,
        nextAttemptAt: giveUp ? null : new Date(Date.now() + waitMins * 60 * 1000),
      },
    });
  }
}

/** Runs every 30 seconds. Retries failed messages, waiting longer after each failure. */
export function startOutbox(log: FastifyBaseLogger) {
  const tick = async () => {
    try {
      const due = await prisma.message.findMany({
        where: {
          direction: "OUTBOUND",
          delivery: "FAILED",
          attempts: { lt: MAX_ATTEMPTS },
          nextAttemptAt: { lte: new Date() },
        },
        include: { conversation: { include: { contact: true } } },
        take: 20,
      });
      for (const m of due) {
        await deliver(m.id, m.conversation, m.body, m.attempts);
      }
      if (due.length > 0) log.info("Outbox retried " + due.length + " message(s)");
    } catch (e) {
      log.error(e, "Outbox run failed");
    }
  };
  setInterval(tick, 30_000);
}

function canSee(user: AuthUser, agentId: string | null) {
  return user.role !== "AGENT" || agentId === null || agentId === user.id;
}

const replyBody = z.object({ body: z.string().trim().min(1).max(4000) });

export async function registerInboxRoutes(app: FastifyInstance) {
  // The list. Agents see their own conversations plus unassigned ones.
  app.get("/inbox", { preHandler: requireAuth() }, async (req) => {
    const user = currentUser(req);
    const show = (req.query as { show?: string }).show === "resolved" ? "resolved" : "open";
    const rows = await prisma.conversation.findMany({
      where: {
        tenantId: user.tenantId,
        status: show === "resolved" ? "RESOLVED" : { in: ["OPEN", "PENDING"] },
        ...(user.role === "AGENT" ? { OR: [{ agentId: user.id }, { agentId: null }] } : {}),
      },
      include: {
        contact: { select: { name: true, company: true } },
        agent: { select: { name: true } },
        messages: { orderBy: { createdAt: "desc" }, take: 1 },
      },
    });
    const items = rows
      .map((c) => ({
        id: c.id,
        channel: c.channel,
        status: c.status,
        queue: c.queue,
        subject: c.subject,
        contact: c.contact,
        agentName: c.agent?.name ?? null,
        mine: c.agentId === user.id,
        unassigned: c.agentId === null,
        lastMessage: c.messages[0]?.body ?? null,
        lastAt: (c.messages[0]?.createdAt ?? c.openedAt).toISOString(),
      }))
      .sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
    return { conversations: items };
  });

  // One conversation with all its messages, oldest first.
  app.get("/inbox/:id", { preHandler: requireAuth() }, async (req, reply) => {
    const user = currentUser(req);
    const { id } = req.params as { id: string };
    const c = await prisma.conversation.findFirst({
      where: { id, tenantId: user.tenantId },
      include: {
        contact: true,
        agent: { select: { name: true } },
        messages: { orderBy: { createdAt: "asc" } },
      },
    });
    if (!c || !canSee(user, c.agentId)) return reply.code(404).send({ error: "Conversation not found." });
    return {
      conversation: {
        id: c.id,
        channel: c.channel,
        status: c.status,
        contact: { name: c.contact.name, company: c.contact.company, email: c.contact.email, phone: c.contact.phone },
        agentName: c.agent?.name ?? null,
        mine: c.agentId === user.id,
        unassigned: c.agentId === null,
        subject: c.subject,
        messages: c.messages.map((m) => ({
          id: m.id,
          direction: m.direction,
          body: m.body,
          delivery: m.delivery,
          attempts: m.attempts,
          createdAt: m.createdAt.toISOString(),
        })),
      },
    };
  });

  // Take an unassigned conversation. If two agents click together, only one wins.
  app.post("/inbox/:id/take", { preHandler: requireAuth() }, async (req, reply) => {
    const user = currentUser(req);
    const { id } = req.params as { id: string };
    const res = await prisma.conversation.updateMany({
      where: { id, tenantId: user.tenantId, agentId: null },
      data: { agentId: user.id },
    });
    if (res.count === 0) return reply.code(409).send({ error: "Someone else already took this conversation." });
    return { ok: true };
  });

  // Reply. The message is saved first, then sent, so it is never lost.
  app.post("/inbox/:id/reply", { preHandler: requireAuth() }, async (req, reply) => {
    const user = currentUser(req);
    const { id } = req.params as { id: string };
    const parsed = replyBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Type a message first." });

    const c = await prisma.conversation.findFirst({
      where: { id, tenantId: user.tenantId },
      include: { contact: true },
    });
    if (!c || !canSee(user, c.agentId)) return reply.code(404).send({ error: "Conversation not found." });
    if (c.channel === "VOICE") return reply.code(400).send({ error: "Voice calls are answered on the phone, not by typing." });
    if (c.agentId && c.agentId !== user.id && user.role === "AGENT") {
      return reply.code(403).send({ error: "This conversation belongs to another agent." });
    }

    if (!c.agentId) {
      await prisma.conversation.updateMany({ where: { id, agentId: null }, data: { agentId: user.id } });
    }
    if (c.status === "RESOLVED") {
      await prisma.conversation.update({ where: { id }, data: { status: "OPEN", closedAt: null } });
    }

    const saved = await prisma.message.create({
      data: { conversationId: id, direction: "OUTBOUND", body: parsed.data.body, delivery: "QUEUED" },
    });
    const done = await deliver(saved.id, c, parsed.data.body, 0);
    return { message: { id: done.id, delivery: done.delivery, attempts: done.attempts } };
  });

  // Close the conversation.
  app.post("/inbox/:id/resolve", { preHandler: requireAuth() }, async (req, reply) => {
    const user = currentUser(req);
    const { id } = req.params as { id: string };
    const c = await prisma.conversation.findFirst({ where: { id, tenantId: user.tenantId } });
    if (!c || !canSee(user, c.agentId)) return reply.code(404).send({ error: "Conversation not found." });
    await prisma.conversation.update({
      where: { id },
      data: { status: "RESOLVED", closedAt: new Date(), agentId: c.agentId ?? user.id },
    });
    return { ok: true };
  });
}
