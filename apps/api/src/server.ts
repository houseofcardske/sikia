import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import { connectors } from "./connectors/registry.js";
import { registerRoutes } from "./routes.js";
import { registerAuthRoutes } from "./auth/routes.js";
import { requireAuth } from "./auth/guard.js";
import { registerInboxRoutes, startOutbox } from "./inbox.js";
import { startEmailInbox } from "./connectors/email.js";

const secret = process.env.JWT_SECRET;
if (!secret || secret.length < 32) {
  throw new Error("JWT_SECRET is missing or too short. Add a long random value to the .env file.");
}

const app = Fastify({ logger: true });
await app.register(cors, { origin: true, credentials: true });
await app.register(cookie);
await app.register(jwt, { secret, cookie: { cookieName: "sikia_token", signed: false } });

// Public: lets monitoring check that the server is up.
app.get("/health", async () => ({ ok: true, time: new Date().toISOString() }));

// Channel health panel: one entry per channel, never hidden or greyed out.
app.get("/channels/health", { preHandler: requireAuth("SUPERVISOR", "ADMIN") }, async () => {
  const results = await Promise.all(
    connectors.map(async (c) => ({ channel: c.channel, ...(await c.healthCheck()) }))
  );
  return { channels: results };
});

await registerAuthRoutes(app);
await registerRoutes(app);
await registerInboxRoutes(app);
startOutbox(app.log);
startEmailInbox(app.log);

const port = Number(process.env.PORT ?? 4001);
await app.listen({ port, host: "0.0.0.0" });
