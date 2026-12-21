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
