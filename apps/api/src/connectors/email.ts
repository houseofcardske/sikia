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
