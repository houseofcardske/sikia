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
