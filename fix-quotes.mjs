// Sikia: stops the quoted old thread ("On ... wrote:") from showing in customer emails.
// Run from the sikia folder:  node fix-quotes.mjs
import fs from "node:fs";
import path from "node:path";

const p = path.join(process.cwd(), "apps", "api", "src", "connectors", "email.ts");
if (!fs.existsSync(p)) {
  console.error("Run this from the sikia folder.");
  process.exit(1);
}
let s = fs.readFileSync(p, "utf8");
const re = /function cleanBody[\s\S]*?\n\}\n/;
if (!re.test(s)) {
  console.error("Could not find the cleanBody function in email.ts. Tell Claude.");
  process.exit(1);
}
if (s.includes("ATTRIBUTION")) {
  console.log("Already fixed.");
  process.exit(0);
}
const fn = String.raw`function cleanBody(text: string): string {
  let t = text.replace(/\r\n/g, "\n");
  // ATTRIBUTION: "On <date>, <name> <address> wrote:" can be split over two lines.
  const attribution = /(^|\n)On (?:[^\n]*\n)?[^\n]*wrote:[ \t]*(\n|$)/;
  const m = attribution.exec(t);
  if (m) t = t.slice(0, m.index);
  const lines = t.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (/^-{2,}\s*(Original Message|Forwarded message)/i.test(line)) break;
    if (/^From:\s.+/.test(line) && kept.length > 0 && kept[kept.length - 1].trim() === "") break;
    if (line.startsWith(">")) continue;
    kept.push(line);
  }
  return kept.join("\n").trim().slice(0, 4000);
}
`;
s = s.replace(re, () => fn);
fs.writeFileSync(p, s);
console.log("updated apps/api/src/connectors/email.ts");
console.log("Restart the API (Ctrl+C, then npm run api). New emails will be cleaned.");
