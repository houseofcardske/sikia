import type { FastifyInstance } from "fastify";
import { prisma } from "./db.js";
import { requireAuth, currentUser } from "./auth/guard.js";
import { startOfToday, firstReply, average } from "./kpi/agents.js";

const DAY = 24 * 60 * 60 * 1000;
const RANGES: Record<string, number> = { today: 0, "7d": 6, "30d": 29 };

export async function registerAgentRoutes(app: FastifyInstance) {
  // Figures per agent, worked out from the calls and messages already in the system.
  app.get("/agents/performance", { preHandler: requireAuth("SUPERVISOR", "ADMIN") }, async (req) => {
    const { tenantId } = currentUser(req);
    const asked = (req.query as { range?: string }).range ?? "today";
    const range = asked in RANGES ? asked : "today";

    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    const from = new Date(startOfToday(tenant?.timezone ?? "Africa/Nairobi").getTime() - RANGES[range] * DAY);

    const agents = await prisma.user.findMany({
      where: { tenantId, role: "AGENT" },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
    const ids = agents.map((a) => a.id);

    const calls = await prisma.call.findMany({
      where: { agentId: { in: ids }, answered: true, startedAt: { gte: from } },
      select: { agentId: true, talkSecs: true, holdSecs: true, wrapSecs: true },
    });

    const resolved = await prisma.conversation.findMany({
      where: { tenantId, agentId: { in: ids }, status: "RESOLVED", closedAt: { gte: from } },
      select: { agentId: true },
    });

    const chats = await prisma.conversation.findMany({
      where: {
        tenantId,
        agentId: { in: ids },
        channel: { not: "VOICE" },
        messages: { some: { direction: "OUTBOUND", createdAt: { gte: from } } },
      },
      select: {
        agentId: true,
        messages: { orderBy: { createdAt: "asc" }, select: { direction: true, createdAt: true } },
      },
    });

    const rows = agents.map((a) => {
      const myCalls = calls.filter((c) => c.agentId === a.id);
      const myChats = chats.filter((c) => c.agentId === a.id);
      const sent = myChats.reduce(
        (n, c) => n + c.messages.filter((m) => m.direction === "OUTBOUND" && m.createdAt >= from).length,
        0
      );
      const replies = myChats
        .map((c) => firstReply(c.messages))
        .filter((r): r is { secs: number; repliedAt: Date } => r !== null && r.repliedAt >= from)
        .map((r) => r.secs);
      return {
        id: a.id,
        name: a.name,
        callsAnswered: myCalls.length,
        avgHandleSecs: average(myCalls.map((c) => c.talkSecs + c.holdSecs + c.wrapSecs)),
        conversationsResolved: resolved.filter((r) => r.agentId === a.id).length,
        messagesSent: sent,
        avgFirstReplySecs: average(replies),
        _replies: replies,
        _handle: myCalls.map((c) => c.talkSecs + c.holdSecs + c.wrapSecs),
      };
    });

    const team = {
      callsAnswered: rows.reduce((n, r) => n + r.callsAnswered, 0),
      avgHandleSecs: average(rows.flatMap((r) => r._handle)),
      conversationsResolved: rows.reduce((n, r) => n + r.conversationsResolved, 0),
      messagesSent: rows.reduce((n, r) => n + r.messagesSent, 0),
      avgFirstReplySecs: average(rows.flatMap((r) => r._replies)),
    };

    const clean = rows
      .map(({ _replies, _handle, ...r }) => r)
      .sort((a, b) => b.callsAnswered - a.callsAnswered || b.conversationsResolved - a.conversationsResolved);

    return { range, from: from.toISOString(), agents: clean, team };
  });
}
