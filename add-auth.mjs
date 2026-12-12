// Sikia: adds user accounts, login and roles.
// Run from the "sikia" folder (the one that contains docker-compose.yml):
//   node add-auth.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const root = process.cwd();
if (!fs.existsSync(path.join(root, "apps", "api", "package.json"))) {
  console.error("Run this from the sikia folder (the one that contains apps and docker-compose.yml).");
  process.exit(1);
}

function write(rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content.replace(/^\n/, ""));
  console.log("wrote   " + rel);
}

// ---------------------------------------------------------------- API files

write("apps/api/src/auth/password.ts", String.raw`
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const KEY_LENGTH = 64;

function derive(password: string, salt: Buffer, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, length, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** Turns a password into a salted hash that is safe to store. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, KEY_LENGTH);
  return "scrypt$" + salt.toString("hex") + "$" + key.toString("hex");
}

/** Checks a typed password against a stored hash. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, keyHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, "hex");
  const key = await derive(password, Buffer.from(saltHex, "hex"), expected.length);
  return key.length === expected.length && timingSafeEqual(key, expected);
}
`);

write("apps/api/src/auth/guard.ts", String.raw`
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
`);

write("apps/api/src/auth/routes.ts", String.raw`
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
`);

write("apps/api/src/server.ts", String.raw`
import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import { connectors } from "./connectors/registry.js";
import { registerRoutes } from "./routes.js";
import { registerAuthRoutes } from "./auth/routes.js";
import { requireAuth } from "./auth/guard.js";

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

const port = Number(process.env.PORT ?? 4001);
await app.listen({ port, host: "0.0.0.0" });
`);

write("apps/api/src/routes.ts", String.raw`
import type { FastifyInstance } from "fastify";
import { prisma } from "./db.js";
import { serviceLevel, abandonRate, asa, aht } from "./kpi/formulas.js";
import { requireAuth, currentUser } from "./auth/guard.js";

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
`);

write("apps/api/prisma/set-passwords.ts", String.raw`
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/auth/password.js";

// Demo only. Never use a shared password like this for real customers.
const DEMO_PASSWORD = "Sikia-demo-2026";

const prisma = new PrismaClient();

async function main() {
  const hash = await hashPassword(DEMO_PASSWORD);
  const result = await prisma.user.updateMany({
    where: { tenantId: "demo-tenant", passwordHash: null },
    data: { passwordHash: hash },
  });
  console.log("Demo password set for " + result.count + " demo user(s).");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
`);

// ---------------------------------------------------------------- Web files

write("apps/web/src/Login.tsx", String.raw`
import { useState } from "react";
import type { FormEvent } from "react";

export default function Login({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      if (r.ok) {
        onDone();
        return;
      }
      const d = await r.json().catch(() => ({}));
      setError(d.error ?? "Could not sign in. Please try again.");
    } catch {
      setError("Cannot reach the Sikia server. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <form className="login" onSubmit={submit}>
        <h1>Sikia</h1>
        <p>Sign in to your call center.</p>

        <label htmlFor="email">Email</label>
        <input
          id="email"
          type="email"
          autoComplete="username"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />

        <label htmlFor="password">Password</label>
        <input
          id="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />

        {error && <p className="problem" role="alert">{error}</p>}

        <button className="btn" type="submit" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </div>
  );
}
`);

write("apps/web/src/Gate.tsx", String.raw`
import { useCallback, useEffect, useState } from "react";
import App from "./App";
import Login from "./Login";

type Role = "AGENT" | "SUPERVISOR" | "ADMIN";
type Me = { name: string; role: Role; tenantName: string };

const ROLE_NAMES: Record<Role, string> = {
  AGENT: "Agent",
  SUPERVISOR: "Supervisor",
  ADMIN: "Admin",
};

function AgentHome() {
  return (
    <main className="page">
      <h2>Your inbox</h2>
      <p className="muted">
        The agent inbox is the next screen to be built. Supervisors and admins see the dashboard.
      </p>
    </main>
  );
}

export default function Gate() {
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<"loading" | "out" | "in" | "error">("loading");

  const check = useCallback(() => {
    fetch("/api/auth/me")
      .then(async (r) => {
        if (r.ok) {
          const d = await r.json();
          setMe(d.user);
          setState("in");
        } else {
          setState("out");
        }
      })
      .catch(() => setState("error"));
  }, []);

  useEffect(() => {
    check();
  }, [check]);

  const signOut = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      // Signing out locally is still the right thing to do.
    }
    setMe(null);
    setState("out");
  };

  if (state === "loading") {
    return (
      <main className="page">
        <p className="muted">Loading…</p>
      </main>
    );
  }

  if (state === "error") {
    return (
      <main className="page">
        <p className="problem">Cannot reach the Sikia server.</p>
        <button className="btn quiet" onClick={check}>Try again</button>
      </main>
    );
  }

  if (state === "out" || !me) return <Login onDone={check} />;

  return (
    <>
      <div className="userbar">
        <span>{me.name} · {ROLE_NAMES[me.role]}</span>
        <button className="btn quiet" onClick={signOut}>Sign out</button>
      </div>
      {me.role === "AGENT" ? <AgentHome /> : <App />}
    </>
  );
}
`);

write("apps/web/src/main.tsx", String.raw`
import { createRoot } from "react-dom/client";
import "./styles.css";
import Gate from "./Gate";

createRoot(document.getElementById("root")!).render(<Gate />);
`);

// styles: append once
{
  const cssPath = path.join(root, "apps/web/src/styles.css");
  const marker = "/* --- sign-in and user bar --- */";
  let css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";
  if (css.includes(marker)) {
    console.log("skipped apps/web/src/styles.css (already updated)");
  } else {
    css += String.raw`

/* --- sign-in and user bar --- */
.userbar {
  max-width: 1100px;
  margin: 0 auto;
  padding: 12px 16px 0;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: 8px 12px;
  color: var(--muted, #5b6b68);
  font-size: 14px;
}
.btn {
  background: var(--teal, #0F6B5C);
  color: #fff;
  border: 0;
  border-radius: 6px;
  padding: 10px 16px;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  width: 100%;
}
.btn:disabled { opacity: 0.6; cursor: default; }
.btn.quiet {
  background: transparent;
  color: var(--teal, #0F6B5C);
  border: 1px solid var(--line, #d5dedb);
  width: auto;
  padding: 4px 12px;
  font-weight: 500;
}
.login-wrap { min-height: 100vh; display: grid; place-items: center; padding: 16px; }
.login {
  width: 100%;
  max-width: 380px;
  background: var(--surface, #ffffff);
  border: 1px solid var(--line, #d5dedb);
  border-radius: 8px;
  padding: 24px;
}
.login h1 { margin: 0 0 4px; color: var(--teal, #0F6B5C); font-size: 32px; }
.login p { margin: 0 0 16px; color: var(--muted, #5b6b68); }
.login p.problem { color: var(--red, #b42318); }
.login label { display: block; font-size: 13px; color: var(--muted, #5b6b68); margin-bottom: 4px; }
.login input {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--line, #d5dedb);
  border-radius: 6px;
  font: inherit;
  margin-bottom: 14px;
}
.login input:focus { outline: 2px solid var(--teal, #0F6B5C); outline-offset: 1px; }
`;
    fs.writeFileSync(cssPath, css);
    console.log("updated apps/web/src/styles.css");
  }
}

// ---------------------------------------------------------------- edits to existing files

// 1. passwordHash column on User
{
  const p = path.join(root, "apps/api/prisma/schema.prisma");
  let s = fs.readFileSync(p, "utf8");
  if (/passwordHash/.test(s)) {
    console.log("skipped schema.prisma (passwordHash already there)");
  } else {
    const re = /^([ \t]*role[ \t]+Role[ \t]+@default\(AGENT\)[^\r\n]*)(\r?\n)/m;
    if (re.test(s)) {
      s = s.replace(re, "$1$2  passwordHash String?$2");
      fs.writeFileSync(p, s);
      console.log("updated apps/api/prisma/schema.prisma");
    } else {
      console.log("!! Could not find the User role line. Add this line inside model User by hand:  passwordHash String?");
    }
  }
}

// 2. npm script
{
  const p = path.join(root, "apps/api/package.json");
  const pkg = JSON.parse(fs.readFileSync(p, "utf8"));
  pkg.scripts = pkg.scripts || {};
  pkg.scripts["db:passwords"] = "tsx --env-file=../../.env prisma/set-passwords.ts";
  fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + "\n");
  console.log("updated apps/api/package.json");
}

// 3. JWT secret in .env (random, generated on your computer)
{
  const p = path.join(root, ".env");
  let env = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  if (/^JWT_SECRET=/m.test(env)) {
    console.log("skipped .env (JWT_SECRET already there)");
  } else {
    if (env.length && !env.endsWith("\n")) env += "\n";
    env += "JWT_SECRET=" + crypto.randomBytes(32).toString("hex") + "\n";
    fs.writeFileSync(p, env);
    console.log("updated .env with a new random JWT_SECRET");
  }
  const ex = path.join(root, ".env.example");
  if (fs.existsSync(ex)) {
    let t = fs.readFileSync(ex, "utf8");
    if (!/^JWT_SECRET=/m.test(t)) {
      if (t.length && !t.endsWith("\n")) t += "\n";
      fs.writeFileSync(ex, t + "JWT_SECRET=change-me-to-a-long-random-value\n");
    }
  }
}

console.log(`
Done. Now run these, in order, from this folder:

  1. npm install -w apps/api @fastify/jwt @fastify/cookie
  2. npm run db:migrate          (when asked for a name, type: add_password)
  3. npm run db:passwords -w apps/api
  4. Restart the API and the web app (stop old ones first)

Demo sign-ins (password for all three: Sikia-demo-2026):
  admin@demo.test   supervisor@demo.test   agent@demo.test
`);
