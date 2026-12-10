import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const tenantId = "demo-tenant";

  const existing = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (existing) {
    console.log("Demo data already exists. Nothing to do.");
    return;
  }

  await prisma.tenant.create({
    data: { id: tenantId, name: "Demo Call Center" },
  });

  await prisma.user.create({
    data: { tenantId, name: "Amina Admin", email: "admin@demo.test", role: "ADMIN" },
  });
  await prisma.user.create({
    data: { tenantId, name: "Sam Supervisor", email: "supervisor@demo.test", role: "SUPERVISOR" },
  });
  const agent = await prisma.user.create({
    data: { tenantId, name: "Joy Agent", email: "agent@demo.test", role: "AGENT", skills: ["sales", "english", "swahili"] },
  });

  const wanjiru = await prisma.contact.create({
    data: { tenantId, name: "Wanjiru Kamau", company: "Kamau Hardware", phone: "+254700000101", email: "wanjiru@demo.test" },
  });
  const brian = await prisma.contact.create({
    data: { tenantId, name: "Brian Otieno", company: "Otieno Logistics", phone: "+254700000102", email: "brian@demo.test" },
  });
  await prisma.contact.create({
    data: { tenantId, name: "Amina Hassan", company: "Coast Fresh Grocers", phone: "+254700000103", email: "amina@demo.test" },
  });

  await prisma.conversation.create({
    data: {
      tenantId,
      contactId: wanjiru.id,
      agentId: agent.id,
      channel: "EMAIL",
      queue: "Sales",
      messages: {
        create: [
          { direction: "INBOUND", body: "Hi, can you send the price list for 50 crates?", delivery: "DELIVERED" },
          { direction: "OUTBOUND", body: "Sent, see the attached PDF. Delivery is every Tuesday.", delivery: "SENT" },
        ],
      },
    },
  });

  await prisma.conversation.create({
    data: {
      tenantId,
      contactId: brian.id,
      agentId: agent.id,
      channel: "VOICE",
      queue: "Sales",
      status: "RESOLVED",
      disposition: "Quote requested",
      closedAt: new Date(),
      calls: {
        create: [
          {
            agentId: agent.id,
            direction: "INBOUND",
            queue: "Sales",
            waitSecs: 12,
            talkSecs: 240,
            holdSecs: 10,
            wrapSecs: 30,
            answered: true,
          },
        ],
      },
    },
  });

  await prisma.deal.create({
    data: { tenantId, contactId: wanjiru.id, title: "Monthly supply, 50 crates", valueKes: 250000, stage: "PROPOSAL" },
  });

  console.log("Demo data created.");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());