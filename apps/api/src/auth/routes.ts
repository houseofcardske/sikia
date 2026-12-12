import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db.js";
import { verifyPassword } from "./password.js";
import { requireAuth, currentUser, type AuthUser } from "./guard.js";

const COOKIE = "sikia_token";
const EIGHT_HOURS = 60 * 60 * 8;

const loginBody = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export async function registerAuthRoutes(app: FastifyInstance) {
  app.post("/auth/login", async (req, reply) => {
    const parsed = loginBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Enter your email and password." });
    }

    const candidates = await prisma.user.findMany({
      where: { email: { equals: parsed.data.email.trim(), mode: "insensitive" } },
      include: { tenant: true },
    });

    for (const u of candidates) {
      if (u.passwordHash && (await verifyPassword(parsed.data.password, u.passwordHash))) {
        const payload: AuthUser = { id: u.id, tenantId: u.tenantId, role: u.role, name: u.name };
        const token = app.jwt.sign(payload, { expiresIn: "8h" });
        reply.setCookie(COOKIE, token, {
          httpOnly: true,
          sameSite: "lax",
          secure: process.env.NODE_ENV === "production",
          path: "/",
          maxAge: EIGHT_HOURS,
        });
        return { user: { name: u.name, role: u.role, tenantName: u.tenant.name } };
      }
    }

    return reply.code(401).send({ error: "Wrong email or password." });
  });

  app.get("/auth/me", { preHandler: requireAuth() }, async (req) => {
    const u = currentUser(req);
    const tenant = await prisma.tenant.findUnique({ where: { id: u.tenantId } });
    return { user: { name: u.name, role: u.role, tenantName: tenant?.name ?? "" } };
  });

  app.post("/auth/logout", async (_req, reply) => {
    reply.clearCookie(COOKIE, { path: "/" });
    return { ok: true };
  });
}
