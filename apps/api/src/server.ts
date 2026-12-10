import Fastify from "fastify";
import cors from "@fastify/cors";
import { connectors } from "./connectors/registry.js";
import { registerRoutes } from "./routes.js";

const app = Fastify({ logger: true });
await app.register(cors, { origin: true });

app.get("/health", async () => ({ ok: true, time: new Date().toISOString() }));

// Channel health panel: one entry per channel, never hidden or greyed out.
app.get("/channels/health", async () => {
  const results = await Promise.all(
    connectors.map(async (c) => ({ channel: c.channel, ...(await c.healthCheck()) }))
  );
  return { channels: results };
});

await registerRoutes(app);

const port = Number(process.env.PORT ?? 4001);
await app.listen({ port, host: "0.0.0.0" });