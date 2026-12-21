import type { FastifyInstance } from "fastify";
import { prisma } from "./db.js";
import { serviceLevel, abandonRate, asa, aht } from "./kpi/formulas.js";
import { requireAuth, currentUser } from "./auth/guard.js";
import { startOfToday } from "./kpi/agents.js";

const round1 = (n: number) => Math.round(n * 10) / 10;

// Every route reads the company (tenant) from the signed-in user, never from the request.
export async function registerRoutes(app: FastifyInstance) {
  // All contacts, A to Z. Any signed-in user.
  app.get("/contacts", { preHandler: requireAuth() }, async (req) => {
    const { tenantId } = currentUser(req);
    const contacts = await prisma.contact.findMany({
      where: { tenantId },
      orderBy: { name: "asc" },
    });
    return { contacts };
  });

  // Conversations, newest first, each with the contact and its latest message.
  app.get("/conversations", { preHandler: requireAuth() }, async (req) => {
    const { tenantId } = currentUser(req);
    const rows = await prisma.conversation.findMany({
      where: { tenantId },
      orderBy: { openedAt: "desc" },
      include: {
        contact: { select: { id: true, name: true, company: true } },
        messages: { orderBy: { createdAt: "desc" }, take: 1 },
      },
    });
    const conversations = rows.map(({ messages, ...c }) => ({
      ...c,
      lastMessage: messages[0] ?? null,
    }));
    return { conversations };
  });

  // KPIs worked out from inbound call records. Supervisors and admins only.
  app.get("/kpis", { preHandler: requireAuth("SUPERVISOR", "ADMIN") }, async (req, reply) => {
    const { tenantId } = currentUser(req);
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) return reply.code(404).send({ error: "Unknown company" });

    const calls = await prisma.call.findMany({
      where: { direction: "INBOUND", conversation: { tenantId }, startedAt: { gte: startOfToday(tenant.timezone) } },
    });

    return {
      callsOffered: calls.length,
      callsAnswered: calls.filter((c) => c.answered).length,
      serviceLevelPct: round1(serviceLevel(calls, tenant.slaTargetSecs)),
      serviceLevelTargetSecs: tenant.slaTargetSecs,
      serviceLevelTargetPct: tenant.slaTargetPct,
      abandonRatePct: round1(abandonRate(calls)),
      avgSpeedOfAnswerSecs: round1(asa(calls)),
      avgHandleTimeSecs: round1(aht(calls)),
    };
  });
}
