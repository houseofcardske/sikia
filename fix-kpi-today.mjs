// Sikia: "Today at a glance" now counts only today's calls (midnight to now, in the company's time zone).
// Run from the sikia folder:  node fix-kpi-today.mjs
import fs from "node:fs";
import path from "node:path";

const p = path.join(process.cwd(), "apps", "api", "src", "routes.ts");
if (!fs.existsSync(p)) {
  console.error("Run this from the sikia folder.");
  process.exit(1);
}
let s = fs.readFileSync(p, "utf8");
if (s.includes("startOfToday")) {
  console.log("Already fixed.");
  process.exit(0);
}
const nl = s.includes("\r\n") ? "\r\n" : "\n";
const edits = [
  [
    'import { requireAuth, currentUser } from "./auth/guard.js";',
    'import { requireAuth, currentUser } from "./auth/guard.js";' + nl + 'import { startOfToday } from "./kpi/agents.js";',
  ],
  [
    'where: { direction: "INBOUND", conversation: { tenantId } },',
    'where: { direction: "INBOUND", conversation: { tenantId }, startedAt: { gte: startOfToday(tenant.timezone) } },',
  ],
];
for (const [a, b] of edits) {
  if (!s.includes(a)) {
    console.error("Could not find this line in routes.ts, so nothing was changed. Tell Claude:\n" + a);
    process.exit(1);
  }
  s = s.replace(a, () => b);
}
fs.writeFileSync(p, s);
console.log("updated apps/api/src/routes.ts");
console.log("The API restarts by itself. Reload the dashboard.");
