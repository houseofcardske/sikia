import "@fastify/jwt";
import type { FastifyReply, FastifyRequest } from "fastify";

export type Role = "AGENT" | "SUPERVISOR" | "ADMIN";

export type AuthUser = {
  id: string;
  tenantId: string;
  role: Role;
  name: string;
};

/** Use as a preHandler. With no roles, any signed-in user is allowed. */
export function requireAuth(...roles: Role[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      await req.jwtVerify();
    } catch {
      return reply.code(401).send({ error: "Please sign in." });
    }
    const user = req.user as AuthUser;
    if (roles.length > 0 && !roles.includes(user.role)) {
      return reply.code(403).send({ error: "You do not have access to this." });
    }
  };
}

export const currentUser = (req: FastifyRequest) => req.user as AuthUser;
