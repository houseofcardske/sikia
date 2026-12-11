import type { FastifyInstance } from "fastify";
import { prisma } from "./db.js";
import { serviceLevel, abandonRate, asa, aht } from "./kpi/formulas.js";

// Temporary: until login exists, every request uses the demo company.
const DEFAULT_TENANT = "demo-tenant";

function tenantOf(query: unknown): string {
  const t = (query as { tenantId?: string } | undefined)?.tenantId;
  return t || DEFAULT_TENANT;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

export async function registerRoutes(app: FastifyInstance) {
  // All contacts, A to Z.
  app.get("/contacts", async (req) => {
    const tenantId = tenantOf(req.query);
    const contacts = await prisma.contact.findMany({
      where: { tenantId },
      orderBy: { name: "asc" },
    });
    return { contacts };
  });

  // Conversations, newest first, each with the contact and its latest message.
  app.get("/conversations", async (req) => {
    const tenantId = tenantOf(req.query);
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

  // KPIs worked out from inbound call records.
  app.get("/kpis", async (req, reply) => {
    const tenantId = tenantOf(req.query);
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) return reply.code(404).send({ error: "Unknown tenant" });

    const calls = await prisma.call.findMany({
      where: { direction: "INBOUND", conversation: { tenantId } },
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