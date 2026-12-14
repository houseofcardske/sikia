import type { FastifyInstance } from "fastify";
import { prisma } from "./db.js";
import { connectors } from "./connectors/registry.js";
import type { Connector, HealthResult } from "./connectors/types.js";
import { requireAuth } from "./auth/guard.js";

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

async function checkDatabase(): Promise<HealthResult & { name: string }> {
  const checkedAt = new Date().toISOString();
  try {
    await withTimeout(prisma.$queryRawUnsafe("SELECT 1"), 3000);
    return { name: "Database", state: "GREEN", checkedAt };
  } catch {
    return {
      name: "Database",
      state: "RED",
      reason: "The database is not answering. Nothing new can be saved.",
      fix: "Start the database (open Docker Desktop, then run start-sikia.cmd).",
      checkedAt,
    };
  }
}

// One channel's trouble never reaches another: each check has its own time limit
// and its own safety net.
async function checkChannel(c: Connector): Promise<HealthResult & { channel: string }> {
  try {
    const r = await withTimeout(c.healthCheck(), 8000);
    return { channel: c.channel, ...r };
  } catch {
    return {
      channel: c.channel,
      state: "RED",
      reason: "The health check did not answer in time.",
      fix: "Sikia checks again in a few seconds.",
      checkedAt: new Date().toISOString(),
    };
  }
}

export async function registerHealthRoute(app: FastifyInstance) {
  app.get("/channels/health", { preHandler: requireAuth("SUPERVISOR", "ADMIN") }, async () => {
    const [database, ...channels] = await Promise.all([checkDatabase(), ...connectors.map(checkChannel)]);
    return { system: [database], channels };
  });
}
