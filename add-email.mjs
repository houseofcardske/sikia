// Sikia: real email connection (send with SMTP, receive with IMAP, live health check).
// Run from the "sikia" folder (the one that contains docker-compose.yml):
//   node add-email.mjs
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

// Replace text once. Skips quietly if already done, warns if the text is not found.
function swap(rel, find, repl, doneMarker) {
  const p = full(rel);
  let s = fs.readFileSync(p, "utf8");
  if (doneMarker && s.includes(doneMarker)) return;
  const idx = typeof find === "string" ? s.indexOf(find) : s.search(find);
  if (idx === -1) {
    console.log("!! Could not update " + rel + " automatically. Tell Claude which file and this line: " + String(find).slice(0, 60));
    return;
  }
  s = s.replace(find, () => repl);
  fs.writeFileSync(p, s);
  console.log("updated " + rel);
}

// ------------------------------------------------------------ connector files

write("apps/api/src/connectors/types.ts", String.raw`
export type HealthResult = {
  state: "GREEN" | "AMBER" | "RED";
  reason?: string;
  checkedAt: string;
};

/** Extra details some channels need. Email uses both. */
export type SendOptions = {
  subject?: string | null;
  inReplyTo?: string | null;
};

export interface Connector {
  channel: "VOICE" | "WHATSAPP" | "MESSENGER" | "INSTAGRAM" | "EMAIL" | "SMS";
  /** Send one message. Throw on failure; the outbox retries with backoff. */
  send(to: string, body: string, opts?: SendOptions): Promise<void>;
  /** Cheap live test used by the health panel and by post-release checks. */
  healthCheck(): Promise<HealthResult>;
}
`);

write("apps/api/src/connectors/registry.ts", String.raw`
import type { Connector, HealthResult } from "./types.js";
import { emailConnector } from "./email.js";

// Placeholder connectors. Replace each with the real provider integration.
function stub(channel: Connector["channel"]): Connector {
  return {
    channel,
    async send() {
      throw new Error(channel + " connector not configured yet");
    },
    async healthCheck(): Promise<HealthResult> {
      return {
        state: "AMBER",
        reason: "Not configured yet",
        checkedAt: new Date().toISOString(),
      };
    },
  };
}

export const connectors: Connector[] = [
  stub("VOICE"),
  stub("WHATSAPP"),
  stub("MESSENGER"),
  stub("INSTAGRAM"),
  emailConnector,
  stub("SMS"),
];
`);

write("apps/api/src/connectors/email.ts", String.raw`
import { createRequire } from "node:module";
import type { FastifyBaseLogger } from "fastify";
import { prisma } from "../db.js";
import type { Connector, HealthResult, SendOptions } from "./types.js";

// These three packages are loaded this way so they work the same on every setup.
const require = createRequire(import.meta.url);
const nodemailer = require("nodemailer");
const { ImapFlow } = require("imapflow");
const { simpleParser } = require("mailparser");

type Config = {
  user: string;
  pass: string;
  fromName: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  tenantId: string;
};

/** Reads the mailbox settings from the .env file. Returns null until they are filled in. */
function config(): Config | null {
  const user = (process.env.EMAIL_USER ?? "").trim();
  const pass = (process.env.EMAIL_APP_PASSWORD ?? "").replace(/\s+/g, "");
  if (!user || !pass) return null;
  return {
    user,
    pass,
    fromName: process.env.EMAIL_FROM_NAME || "Sikia Support",
    imapHost: process.env.EMAIL_IMAP_HOST || "imap.gmail.com",
    imapPort: Number(process.env.EMAIL_IMAP_PORT) || 993,
    smtpHost: process.env.EMAIL_SMTP_HOST || "smtp.gmail.com",
    smtpPort: Number(process.env.EMAIL_SMTP_PORT) || 465,
    tenantId: process.env.EMAIL_TENANT_ID || "demo-tenant",
  };
}

function smtp(c: Config) {
  return nodemailer.createTransport({
    host: c.smtpHost,
    port: c.smtpPort,
    secure: c.smtpPort === 465,
    auth: { user: c.user, pass: c.pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });
}

function imap(c: Config) {
  const client = new ImapFlow({
    host: c.imapHost,
    port: c.imapPort,
    secure: c.imapPort === 993,
    auth: { user: c.user, pass: c.pass },
    logger: false,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 30000,
  });
  // Without this, a network drop would stop the whole server.
  client.on("error", () => {});
  return client;
}

/** A plain-words reason for the health panel. Never includes the password. */
function reasonFor(e: unknown): string {
  const err = e as { authenticationFailed?: boolean; code?: string };
  if (err?.authenticationFailed || err?.code === "EAUTH") {
    return "The mailbox rejected the email address or app password.";
  }
  const network = ["ENOTFOUND", "ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "ESOCKET", "EDNS", "ETIMEOUT"];
  if (err?.code && network.includes(err.code)) {
    return "Cannot reach the mail server. Check the internet connection.";
  }
  return "The mail check failed. The API log has the details.";
}

// ---------------------------------------------------------------- health

const poll: { startedAt: number | null; lastOkAt: number | null } = { startedAt: null, lastOkAt: null };
let cached: { at: number; result: HealthResult } | null = null;
let inflight: Promise<HealthResult> | null = null;

async function runCheck(c: Config): Promise<HealthResult> {
  const checkedAt = new Date().toISOString();
  try {
    await smtp(c).verify();
    const client = imap(c);
    await client.connect();
    await client.logout();
    const lastGood = poll.lastOkAt ?? poll.startedAt;
    if (lastGood && Date.now() - lastGood > 5 * 60 * 1000) {
      return { state: "AMBER", reason: "Incoming email has not been checked for over 5 minutes.", checkedAt };
    }
    return { state: "GREEN", checkedAt };
  } catch (e) {
    return { state: "RED", reason: reasonFor(e), checkedAt };
  }
}

async function health(): Promise<HealthResult> {
  const c = config();
  if (!c) {
    return { state: "AMBER", reason: "Not configured yet", checkedAt: new Date().toISOString() };
  }
  // A real login test at most once a minute, however often the dashboard asks.
  if (cached && Date.now() - cached.at < 60_000) return cached.result;
  if (!inflight) {
    inflight = runCheck(c)
      .then((result) => {
        cached = { at: Date.now(), result };
        return result;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

// ---------------------------------------------------------------- sending

export const emailConnector: Connector = {
  channel: "EMAIL",

  async send(to: string, body: string, opts?: SendOptions) {
    const c = config();
    if (!c) throw new Error("Email is not set up yet");
    const base = opts?.subject?.trim();
    const subject = base ? (/^re:/i.test(base) ? base : "Re: " + base) : "Re: your message";
    await smtp(c).sendMail({
      from: { name: c.fromName, address: c.user },
      to,
      subject,
      text: body,
      ...(opts?.inReplyTo ? { inReplyTo: opts.inReplyTo, references: opts.inReplyTo } : {}),
    });
  },

  healthCheck: health,
};

// ---------------------------------------------------------------- receiving

/** Keeps only what the customer just wrote, not the quoted copy of the old thread. */
function cleanBody(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (/^On .+ wrote:\s*$/i.test(line)) break;
    if (/^-{2,}\s*(Original Message|Forwarded message)/i.test(line)) break;
    if (/^From:\s.+/.test(line) && kept.length > 0 && kept[kept.length - 1].trim() === "") break;
    if (line.startsWith(">")) continue;
    kept.push(line);
  }
  return kept.join("\n").trim().slice(0, 4000);
}

async function importOne(c: Config, raw: Buffer, messageId: string) {
  const mail = await simpleParser(raw);
  const from = mail.from?.value?.[0];
  const address: string = (from?.address ?? "").trim().toLowerCase();
  if (!address || address === c.user.toLowerCase()) return; // ignore our own mail

  const subject: string = (mail.subject ?? "").trim() || "(no subject)";
  const text: string = cleanBody(mail.text ?? "") || subject;

  let contact = await prisma.contact.findFirst({
    where: { tenantId: c.tenantId, email: { equals: address, mode: "insensitive" } },
  });
  if (!contact) {
    contact = await prisma.contact.create({
      data: { tenantId: c.tenantId, name: (from?.name ?? "").trim() || address, email: address },
    });
  }

  let convo = await prisma.conversation.findFirst({
    where: { tenantId: c.tenantId, contactId: contact.id, channel: "EMAIL", status: { in: ["OPEN", "PENDING"] } },
    orderBy: { openedAt: "desc" },
  });
  if (!convo) {
    convo = await prisma.conversation.create({
      data: { tenantId: c.tenantId, contactId: contact.id, channel: "EMAIL", status: "OPEN", subject },
    });
  }

  await prisma.message.create({
    data: {
      conversationId: convo.id,
      direction: "INBOUND",
      body: text,
      delivery: "DELIVERED",
      externalId: messageId,
      createdAt: mail.date ?? new Date(),
    },
  });
}

async function pollOnce(c: Config, log: FastifyBaseLogger) {
  const client = imap(c);
  await client.connect();
  try {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const since = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      const heads: { uid: number; id: string }[] = [];
      for await (const m of client.fetch({ since }, { envelope: true, uid: true })) {
        heads.push({ uid: m.uid, id: m.envelope?.messageId || "noid-" + m.uid });
      }
      if (heads.length > 0) {
        const known = await prisma.message.findMany({
          where: { externalId: { in: heads.map((h) => h.id) } },
          select: { externalId: true },
        });
        const seen = new Set(known.map((k) => k.externalId));
        const fresh = heads.filter((h) => !seen.has(h.id)).slice(0, 25);
        for (const h of fresh) {
          const msg = await client.fetchOne(String(h.uid), { source: true }, { uid: true });
          if (!msg || !msg.source) continue;
          try {
            await importOne(c, msg.source, h.id);
          } catch (e) {
            const code = (e as { code?: string }).code;
            if (code !== "P2002") log.error(e, "Could not import one email"); // P2002 = already imported
          }
        }
        if (fresh.length > 0) log.info("Email: checked " + fresh.length + " new message(s)");
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

/** Checks the mailbox for new customer emails every 30 seconds. */
export function startEmailInbox(log: FastifyBaseLogger) {
  let running = false;
  const tick = async () => {
    const c = config();
    if (!c || running) return;
    running = true;
    if (poll.startedAt === null) poll.startedAt = Date.now();
    try {
      await pollOnce(c, log);
      poll.lastOkAt = Date.now();
    } catch (e) {
      log.error(e, "Email check failed: " + reasonFor(e));
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 3000);
  setInterval(tick, 30_000);
  if (!config()) log.info("Email is not set up yet. Fill in EMAIL_USER and EMAIL_APP_PASSWORD in the .env file.");
}
`);

// ------------------------------------------------------------ edits to existing files

// database: two optional columns
{
  const p = full("apps/api/prisma/schema.prisma");
  let s = fs.readFileSync(p, "utf8");
  let changed = false;
  if (!/externalId/.test(s)) {
    const re = /(model Message \{\r?\n[^\r\n]*\r?\n)/;
    if (re.test(s)) {
      s = s.replace(re, "$1  externalId     String?  @unique\n");
      changed = true;
    } else console.log("!! Could not add externalId to model Message. Add this line inside it:  externalId String? @unique");
  }
  if (!/model Conversation \{[\s\S]*?subject/.test(s)) {
    const re = /(model Conversation \{\r?\n[^\r\n]*\r?\n)/;
    if (re.test(s)) {
      s = s.replace(re, "$1  subject     String?\n");
      changed = true;
    } else console.log("!! Could not add subject to model Conversation. Add this line inside it:  subject String?");
  }
  if (changed) {
    fs.writeFileSync(p, s);
    console.log("updated apps/api/prisma/schema.prisma");
  }
}

// inbox.ts: pass subject and reply reference to the connector, return subject to the screen
swap(
  "apps/api/src/inbox.ts",
  "type Target = { id: string; channel: string; contact: { email: string | null; phone: string | null } };",
  "type Target = { id: string; channel: string; subject?: string | null; contact: { email: string | null; phone: string | null } };",
  "subject?: string | null; contact"
);
swap(
  "apps/api/src/inbox.ts",
  "    await connector.send(to, body);",
  [
    "    const lastIn = await prisma.message.findFirst({",
    '      where: { conversationId: convo.id, direction: "INBOUND", externalId: { not: null } },',
    '      orderBy: { createdAt: "desc" },',
    "      select: { externalId: true },",
    "    });",
    "    await connector.send(to, body, { subject: convo.subject ?? null, inReplyTo: lastIn?.externalId ?? null });",
  ].join("\n"),
  "const lastIn"
);
swap("apps/api/src/inbox.ts", "        queue: c.queue,\n", "        queue: c.queue,\n        subject: c.subject,\n", "subject: c.subject,\n        contact");
swap("apps/api/src/inbox.ts", "        messages: c.messages.map((m) => ({", "        subject: c.subject,\n        messages: c.messages.map((m) => ({", "subject: c.subject,\n        messages");

// server.ts: start the mailbox checker
swap(
  "apps/api/src/server.ts",
  'import { registerInboxRoutes, startOutbox } from "./inbox.js";',
  'import { registerInboxRoutes, startOutbox } from "./inbox.js";\nimport { startEmailInbox } from "./connectors/email.js";',
  "startEmailInbox"
);
swap("apps/api/src/server.ts", "startOutbox(app.log);", "startOutbox(app.log);\nstartEmailInbox(app.log);", "startEmailInbox(app.log)");

// web: show the email subject in the conversation header
swap("apps/web/src/Inbox.tsx", "type Thread = {\n  id: string;\n  channel: string;", "type Thread = {\n  id: string;\n  subject: string | null;\n  channel: string;", "subject: string | null;\n  channel");
swap("apps/web/src/Inbox.tsx", "<h2>{thread.contact.name}</h2>", "<h2>{thread.contact.name}</h2>\n                {thread.subject && <p><b>{thread.subject}</b></p>}", "thread.subject &&");

// .env: mailbox settings (you fill in the first two)
{
  const add = (file, lines) => {
    const p = full(file);
    if (!fs.existsSync(p)) return;
    let t = fs.readFileSync(p, "utf8");
    let out = "";
    for (const [k, v] of lines) {
      if (!new RegExp("^" + k + "=", "m").test(t)) out += k + "=" + v + "\n";
    }
    if (out) {
      if (t.length && !t.endsWith("\n")) t += "\n";
      fs.writeFileSync(p, t + out);
      console.log("updated " + file);
    }
  };
  const settings = [
    ["EMAIL_USER", ""],
    ["EMAIL_APP_PASSWORD", ""],
    ["EMAIL_FROM_NAME", "Sikia Support"],
    ["EMAIL_IMAP_HOST", "imap.gmail.com"],
    ["EMAIL_IMAP_PORT", "993"],
    ["EMAIL_SMTP_HOST", "smtp.gmail.com"],
    ["EMAIL_SMTP_PORT", "465"],
    ["EMAIL_TENANT_ID", "demo-tenant"],
  ];
  add(".env", settings);
  add(".env.example", settings);
}

console.log(`
Done. Now, from this folder:

  1. Stop the API (Ctrl+C), then:
       npm install -w apps/api nodemailer imapflow mailparser
  2. npm run db:migrate          (when asked for a name, type: add_email_fields)
  3. Open the .env file in VS Code and fill in two lines:
       EMAIL_USER=your test gmail address
       EMAIL_APP_PASSWORD=the 16-letter app password
     Save the file. Never paste the password into chat or commit it.
  4. npm run api
`);
