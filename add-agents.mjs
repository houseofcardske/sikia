// Sikia: agent performance screen (supervisors and admins) with automatic figures per agent,
// plus a demo-data script so the screen has something to show.
// Run from the "sikia" folder (the one that contains docker-compose.yml):
//   node add-agents.mjs
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
if (!fs.existsSync(path.join(root, "apps", "api", "src", "inbox.ts"))) {
  console.error("Run this from the sikia folder, after the inbox step is done (add-inbox.mjs).");
  process.exit(1);
}

const full = (rel) => path.join(root, rel);
function write(rel, content) {
  fs.mkdirSync(path.dirname(full(rel)), { recursive: true });
  fs.writeFileSync(full(rel), content.replace(/^\n/, ""));
  console.log("wrote   " + rel);
}

// ------------------------------------------------------------ API

write("apps/api/src/kpi/agents.ts", String.raw`
/** Midnight at the start of today in the given time zone, as a real instant. */
export function startOfToday(timeZone: string, now: Date = new Date()): Date {
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const midnightAsUtc = new Date(ymd + "T00:00:00Z");
  const offset = new Date(now.toLocaleString("en-US", { timeZone })).getTime() - new Date(now.toLocaleString("en-US", { timeZone: "UTC" })).getTime();
  return new Date(midnightAsUtc.getTime() - offset);
}

type Msg = { direction: string; createdAt: Date };

/**
 * First reply time: from the customer's first message to the first answer after it.
 * Returns null when the customer wrote but nobody has answered yet.
 */
export function firstReply(msgs: Msg[]): { secs: number; repliedAt: Date } | null {
  const firstIn = msgs.find((m) => m.direction === "INBOUND");
  if (!firstIn) return null;
  const reply = msgs.find((m) => m.direction === "OUTBOUND" && m.createdAt.getTime() > firstIn.createdAt.getTime());
  if (!reply) return null;
  return { secs: Math.round((reply.createdAt.getTime() - firstIn.createdAt.getTime()) / 1000), repliedAt: reply.createdAt };
}

export const average = (xs: number[]): number | null =>
  xs.length === 0 ? null : Math.round(xs.reduce((a, b) => a + b, 0) / xs.length);
`);

write("apps/api/src/agents.ts", String.raw`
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
`);

write("apps/api/prisma/seed-activity.ts", String.raw`
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/auth/password.js";
import { startOfToday } from "../src/kpi/agents.js";

// Demo only. Creates three more demo agents and about a week of made-up calls and chats
// so the agent screen has something to show. Safe to run again: it replaces its own data.
const TENANT = "demo-tenant";
const MARK = "demo-activity";
const DEMO_PASSWORD = "Sikia-demo-2026";
const DAY = 24 * 60 * 60 * 1000;

const prisma = new PrismaClient();

// Same numbers every run, so the demo looks the same each time.
let seed = 20261214;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const between = (lo: number, hi: number) => Math.round(lo + rand() * (hi - lo));
const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];

const PEOPLE = [
  ["Achieng Odhiambo", "Odhiambo Supplies"], ["Mwangi Karanja", "Karanja Traders"], ["Fatuma Hassan", "Hassan Wholesale"],
  ["Kiprop Chebet", "Chebet Farms"], ["Njeri Gathoni", "Gathoni Stores"], ["Otieno Ouma", "Ouma Logistics"],
  ["Wambui Maina", "Maina Hardware"], ["Juma Salim", "Salim Foods"], ["Naliaka Wekesa", "Wekesa Dairy"],
  ["Muthoni Kariuki", "Kariuki Pharmacy"], ["Abdi Mohamed", "Mohamed Textiles"], ["Cherono Rotich", "Rotich Agrovet"],
  ["Mutua Kioko", "Kioko Electricals"], ["Adhiambo Onyango", "Onyango Fresh"], ["Kamau Njoroge", "Njoroge Motors"],
  ["Halima Abdalla", "Abdalla Spices"], ["Barasa Simiyu", "Simiyu Builders"], ["Wanjiru Ndung'u", "Ndung'u Bakery"],
  ["Langat Kosgei", "Kosgei Tea"], ["Akinyi Awuor", "Awuor Salon"],
];
const OUTCOMES = ["Quote requested", "Payment follow-up", "Order status given", "Complaint resolved", "Delivery rescheduled"];
const QUESTIONS = [
  "Hi, can you send the price list?", "Where is my order? It was due yesterday.", "I paid by M-Pesa but have not received confirmation.",
  "Do you deliver to Nakuru on Fridays?", "Please send me an invoice for last month.", "Can I change my delivery address?",
];
const ANSWERS = [
  "Sure, I have sent it to you. Anything else?", "Thanks for waiting. It is on the way and arrives today.", "I can see your payment. Confirmation is on its way.",
  "Yes, we deliver there on Fridays.", "Done. The invoice is attached.", "Yes, I have updated the address for you.",
];

// Each agent works at a different pace, so the screen has real differences to show.
const PROFILES: Record<string, { calls: [number, number]; talk: [number, number]; reply: [number, number]; chats: [number, number] }> = {
  "agent@demo.test": { calls: [4, 8], talk: [150, 280], reply: [60, 150], chats: [2, 4] },
  "amina@demo.test": { calls: [7, 11], talk: [110, 200], reply: [25, 70], chats: [3, 6] },
  "peter@demo.test": { calls: [3, 6], talk: [240, 420], reply: [150, 420], chats: [1, 3] },
  "grace@demo.test": { calls: [5, 9], talk: [160, 290], reply: [70, 180], chats: [2, 5] },
};

async function main() {
  // 1. Remove what an earlier run made.
  await prisma.message.deleteMany({ where: { conversation: { queue: MARK } } });
  await prisma.call.deleteMany({ where: { conversation: { queue: MARK } } });
  await prisma.conversation.deleteMany({ where: { queue: MARK } });
  await prisma.contact.deleteMany({ where: { tenantId: TENANT, tags: { has: MARK } } });

  // 2. Agents.
  const hash = await hashPassword(DEMO_PASSWORD);
  for (const [name, email] of [["Amina Wanjiru", "amina@demo.test"], ["Peter Kamau", "peter@demo.test"], ["Grace Achieng", "grace@demo.test"]]) {
    await prisma.user.upsert({
      where: { tenantId_email: { tenantId: TENANT, email } },
      update: {},
      create: { tenantId: TENANT, name, email, role: "AGENT", passwordHash: hash },
    });
  }
  const agents = await prisma.user.findMany({ where: { tenantId: TENANT, role: "AGENT" } });

  // 3. A pool of made-up customers.
  await prisma.contact.createMany({
    data: PEOPLE.map(([name, company], i) => ({
      tenantId: TENANT, name, company, tags: [MARK],
      phone: "+2547" + String(10000000 + i * 137), email: name.split(" ")[0].toLowerCase() + i + "@customer.test",
    })),
  });
  const contacts = await prisma.contact.findMany({ where: { tenantId: TENANT, tags: { has: MARK } } });

  const tenant = await prisma.tenant.findUnique({ where: { id: TENANT } });
  const today = startOfToday(tenant?.timezone ?? "Africa/Nairobi");
  const now = Date.now();
  let calls = 0, chats = 0, abandoned = 0;

  for (let d = 6; d >= 0; d--) {
    const dayStart = today.getTime() - d * DAY;
    const at = () => new Date(dayStart + (8 + rand() * 9) * 3600 * 1000);

    for (const agent of agents) {
      const p = PROFILES[agent.email];
      if (!p) continue;

      for (let i = between(p.calls[0], p.calls[1]); i > 0; i--) {
        const start = at();
        if (start.getTime() > now) continue;
        const talk = between(p.talk[0], p.talk[1]), hold = between(0, 40), wrap = between(20, 90);
        await prisma.conversation.create({
          data: {
            tenantId: TENANT, contactId: pick(contacts).id, agentId: agent.id, channel: "VOICE", status: "RESOLVED",
            queue: MARK, disposition: pick(OUTCOMES), openedAt: start, closedAt: new Date(start.getTime() + (talk + hold + wrap) * 1000),
            calls: { create: { direction: "INBOUND", agentId: agent.id, waitSecs: between(4, 30), talkSecs: talk, holdSecs: hold, wrapSecs: wrap, answered: true, startedAt: start } },
          },
        });
        calls++;
      }

      for (let i = between(p.chats[0], p.chats[1]); i > 0; i--) {
        const first = at();
        if (first.getTime() > now) continue;
        const wait = between(p.reply[0], p.reply[1]);
        const replyAt = new Date(first.getTime() + wait * 1000);
        if (replyAt.getTime() > now) continue;
        const channel = rand() < 0.6 ? "WHATSAPP" : "EMAIL";
        const q = pick(QUESTIONS), a = pick(ANSWERS);
        const messages = [
          { direction: "INBOUND" as const, body: q, delivery: "DELIVERED" as const, createdAt: first },
          { direction: "OUTBOUND" as const, body: a, delivery: "DELIVERED" as const, createdAt: replyAt },
        ];
        if (rand() < 0.5) messages.push({ direction: "OUTBOUND" as const, body: "Let me know if you need anything else.", delivery: "DELIVERED" as const, createdAt: new Date(replyAt.getTime() + between(30, 120) * 1000) });
        await prisma.conversation.create({
          data: {
            tenantId: TENANT, contactId: pick(contacts).id, agentId: agent.id, channel, status: "RESOLVED", queue: MARK,
            openedAt: first, closedAt: new Date(replyAt.getTime() + between(120, 900) * 1000), messages: { create: messages },
          },
        });
        chats++;
      }
    }

    // A few callers hang up before anyone answers, as in a real call center.
    for (let i = between(0, 2); i > 0; i--) {
      const start = at();
      if (start.getTime() > now) continue;
      await prisma.conversation.create({
        data: {
          tenantId: TENANT, contactId: pick(contacts).id, channel: "VOICE", status: "RESOLVED", queue: MARK, openedAt: start, closedAt: start,
          calls: { create: { direction: "INBOUND", waitSecs: between(30, 90), answered: false, startedAt: start } },
        },
      });
      abandoned++;
    }
  }

  console.log("Demo activity ready: " + calls + " answered calls, " + chats + " chats, " + abandoned + " abandoned calls.");
  console.log("New demo agents (password " + DEMO_PASSWORD + "): amina@demo.test, peter@demo.test, grace@demo.test");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
`);

// ------------------------------------------------------------ web

write("apps/web/src/Agents.tsx", String.raw`
import { useEffect, useState } from "react";

type Row = {
  id: string;
  name: string;
  callsAnswered: number;
  avgHandleSecs: number | null;
  conversationsResolved: number;
  messagesSent: number;
  avgFirstReplySecs: number | null;
};

type Team = Omit<Row, "id" | "name">;
type Payload = { range: string; from: string; agents: Row[]; team: Team };

const RANGES: { key: string; label: string }[] = [
  { key: "today", label: "Today" },
  { key: "7d", label: "Last 7 days" },
  { key: "30d", label: "Last 30 days" },
];

const secs = (s: number | null) => {
  if (s === null) return "–";
  const m = Math.floor(s / 60);
  return m > 0 ? m + "m " + (s % 60) + "s" : s + "s";
};

export default function Agents() {
  const [range, setRange] = useState("today");
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let stop = false;
    const load = () =>
      fetch("/api/agents/performance?range=" + range)
        .then((r) => {
          if (!r.ok) throw new Error(String(r.status));
          return r.json();
        })
        .then((d: Payload) => {
          if (!stop) {
            setData(d);
            setError("");
          }
        })
        .catch(() => {
          if (!stop) setError("Cannot load agent figures right now.");
        });
    setData(null);
    load();
    const t = setInterval(load, 30000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [range]);

  const maxCalls = data ? Math.max(1, ...data.agents.map((a) => a.callsAnswered)) : 1;

  return (
    <main className="page">
      <header className="top">
        <h1>Agents</h1>
        <span className="sub">Worked out automatically from calls and messages</span>
      </header>

      <div className="range" role="group" aria-label="Time period">
        {RANGES.map((r) => (
          <button key={r.key} className={range === r.key ? "on" : ""} onClick={() => setRange(r.key)}>
            {r.label}
          </button>
        ))}
      </div>

      {error && <p className="problem">{error}</p>}
      {!data && !error && <p className="muted">Loading…</p>}

      {data && (
        <>
          <div className="tiles">
            <div className="tile"><div className="tile-name">Calls answered</div><div className="tile-value">{data.team.callsAnswered}</div><div className="tile-note">All agents</div></div>
            <div className="tile"><div className="tile-name">Average handle time</div><div className="tile-value">{secs(data.team.avgHandleSecs)}</div><div className="tile-note">Talk, hold and wrap-up</div></div>
            <div className="tile"><div className="tile-name">Conversations resolved</div><div className="tile-value">{data.team.conversationsResolved}</div><div className="tile-note">Calls and chats</div></div>
            <div className="tile"><div className="tile-name">Average first reply</div><div className="tile-value">{secs(data.team.avgFirstReplySecs)}</div><div className="tile-note">WhatsApp and email</div></div>
          </div>

          {data.agents.length === 0 && <p className="muted">There are no agents yet.</p>}

          {data.agents.length > 0 && (
            <div className="table-wrap">
              <table className="agents-table">
                <thead>
                  <tr>
                    <th scope="col">Agent</th>
                    <th scope="col">Calls answered</th>
                    <th scope="col">Handle time</th>
                    <th scope="col">Resolved</th>
                    <th scope="col">Messages sent</th>
                    <th scope="col">First reply</th>
                  </tr>
                </thead>
                <tbody>
                  {data.agents.map((a) => (
                    <tr key={a.id}>
                      <th scope="row">{a.name}</th>
                      <td>
                        <span className="bar-cell">
                          <span className="bar" style={{ width: Math.round((a.callsAnswered / maxCalls) * 100) + "%" }} />
                          <span className="bar-num">{a.callsAnswered}</span>
                        </span>
                      </td>
                      <td>{secs(a.avgHandleSecs)}</td>
                      <td>{a.conversationsResolved}</td>
                      <td>{a.messagesSent}</td>
                      <td>{secs(a.avgFirstReplySecs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <p className="muted foot">
            Handle time is talk, hold and wrap-up added together. First reply is the time from the customer's first
            message to the agent's first answer. A dash means there was nothing to measure in this period.
          </p>
        </>
      )}
    </main>
  );
}
`);

{
  const cssPath = full("apps/web/src/styles.css");
  const marker = "/* --- agents screen --- */";
  let css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";
  if (css.includes(marker)) {
    console.log("skipped apps/web/src/styles.css (already updated)");
  } else {
    css += String.raw`

/* --- agents screen --- */
.range { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0 16px; }
.range button { background: var(--surface, #fff); border: 1px solid var(--line, #d5dedb); border-radius: 999px; padding: 6px 16px; font: inherit; color: var(--muted, #5b6b68); cursor: pointer; }
.range button.on { background: var(--teal, #0F6B5C); border-color: var(--teal, #0F6B5C); color: #fff; font-weight: 600; }
.table-wrap { margin-top: 20px; overflow-x: auto; background: var(--surface, #fff); border: 1px solid var(--line, #d5dedb); border-radius: 8px; }
.agents-table { width: 100%; min-width: 640px; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.agents-table th, .agents-table td { text-align: left; padding: 12px 16px; border-bottom: 1px solid var(--line, #d5dedb); white-space: nowrap; }
.agents-table thead th { font-size: 13px; font-weight: 600; color: var(--muted, #5b6b68); }
.agents-table tbody th { font-weight: 600; }
.agents-table tbody tr:last-child th, .agents-table tbody tr:last-child td { border-bottom: 0; }
.bar-cell { display: flex; align-items: center; gap: 10px; min-width: 150px; }
.bar { display: block; height: 8px; min-width: 2px; border-radius: 4px; background: var(--teal, #0F6B5C); flex: none; max-width: 110px; }
.bar-num { font-weight: 600; }
.foot { margin-top: 12px; font-size: 13px; max-width: 70ch; }
`;
    fs.writeFileSync(cssPath, css);
    console.log("updated apps/web/src/styles.css");
  }
}

// ------------------------------------------------------------ edits to existing files

function swap(rel, find, repl, doneMarker) {
  const p = full(rel);
  let s = fs.readFileSync(p, "utf8");
  if (s.includes(doneMarker)) return;
  if (!s.includes(find)) {
    console.log("!! Could not update " + rel + " automatically. Tell Claude this line was not found:\n   " + find);
    return;
  }
  fs.writeFileSync(p, s.replace(find, () => repl));
  console.log("updated " + rel);
}

swap("apps/api/src/server.ts", 'import { registerInboxRoutes, startOutbox } from "./inbox.js";', 'import { registerInboxRoutes, startOutbox } from "./inbox.js";\nimport { registerAgentRoutes } from "./agents.js";', "registerAgentRoutes");
swap("apps/api/src/server.ts", "await registerInboxRoutes(app);", "await registerInboxRoutes(app);\nawait registerAgentRoutes(app);", "await registerAgentRoutes(app)");

swap("apps/web/src/Gate.tsx", 'import Inbox from "./Inbox";', 'import Inbox from "./Inbox";\nimport Agents from "./Agents";', "import Agents");
swap("apps/web/src/Gate.tsx", 'useState<"dash" | "inbox">', 'useState<"dash" | "inbox" | "agents">', '"dash" | "inbox" | "agents"');
swap(
  "apps/web/src/Gate.tsx",
  '<button className={tab === "inbox" ? "on" : ""} onClick={() => setTab("inbox")}>Inbox</button>',
  '<button className={tab === "inbox" ? "on" : ""} onClick={() => setTab("inbox")}>Inbox</button>\n        <button className={tab === "agents" ? "on" : ""} onClick={() => setTab("agents")}>Agents</button>',
  'setTab("agents")'
);
swap("apps/web/src/Gate.tsx", '{tab === "dash" ? <App /> : <Inbox />}', '{tab === "dash" ? <App /> : tab === "inbox" ? <Inbox /> : <Agents />}', "<Agents />}");

{
  const p = full("apps/api/package.json");
  const pkg = JSON.parse(fs.readFileSync(p, "utf8"));
  pkg.scripts = pkg.scripts || {};
  pkg.scripts["db:activity"] = "tsx --env-file=../../.env prisma/seed-activity.ts";
  fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + "\n");
  console.log("updated apps/api/package.json");
}

console.log(`
Done. Now, from this folder:

  1. Restart the API (Ctrl+C in its window, then npm run api).
  2. Add made-up agents and a week of made-up activity (demo only):
       npm run db:activity -w apps/api
  3. Sign in as supervisor@demo.test and open the new Agents tab.

The made-up activity also changes the dashboard figures (service level and so on),
because those are worked out from the same calls. Run step 2 again any time to reset it.
`);
