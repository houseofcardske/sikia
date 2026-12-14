// Sikia: honest channel health panel.
// Every channel (and the database) states its real problem in plain words,
// what to do about it, and when it was last checked.
// Run from the "sikia" folder (the one that contains docker-compose.yml):
//   node add-health.mjs
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
if (!fs.existsSync(path.join(root, "apps", "api", "src", "connectors", "email.ts"))) {
  console.error("Run this from the sikia folder, after the email step is done (add-email.mjs).");
  process.exit(1);
}

const full = (rel) => path.join(root, rel);
function write(rel, content) {
  fs.mkdirSync(path.dirname(full(rel)), { recursive: true });
  fs.writeFileSync(full(rel), content.replace(/^\n/, ""));
  console.log("wrote   " + rel);
}

// ------------------------------------------------------------ API

write("apps/api/src/connectors/types.ts", String.raw`
export type HealthResult = {
  state: "GREEN" | "AMBER" | "RED";
  /** What is wrong, in plain words. */
  reason?: string;
  /** What to do about it, in plain words. */
  fix?: string;
  /** false when nobody has set this channel up yet. It is then not a fault. */
  configured?: boolean;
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
      throw new Error(channel + " is not set up yet");
    },
    async healthCheck(): Promise<HealthResult> {
      return {
        state: "AMBER",
        configured: false,
        reason: "Not set up yet.",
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

/** Plain-words reason and next step for the health panel. Never includes the password. */
function describe(e: unknown): { reason: string; fix: string } {
  const err = e as { authenticationFailed?: boolean; code?: string; name?: string };
  if (err?.authenticationFailed || err?.code === "EAUTH") {
    return {
      reason: "The mailbox rejected the email address or app password.",
      fix: "Create a new app password for the mailbox and update it in the settings file.",
    };
  }
  const network = ["ENOTFOUND", "ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "ESOCKET", "EDNS", "ETIMEOUT"];
  if (err?.code && network.includes(err.code)) {
    return {
      reason: "Cannot reach the mail server.",
      fix: "Check the internet connection of the computer running Sikia. Sikia keeps trying by itself.",
    };
  }
  if (err?.name === "PrismaClientInitializationError" || err?.code === "P1001") {
    return {
      reason: "Email logs in fine, but Sikia's database is not answering, so new mail cannot be saved.",
      fix: "Start the database. Sikia picks up the waiting mail afterwards.",
    };
  }
  return {
    reason: "The mail check failed in an unexpected way.",
    fix: "Sikia keeps trying. The API log has the details.",
  };
}

// ---------------------------------------------------------------- health

const poll: {
  startedAt: number | null;
  lastOkAt: number | null;
  lastError: { reason: string; fix: string } | null;
} = { startedAt: null, lastOkAt: null, lastError: null };
let cached: { at: number; result: HealthResult } | null = null;
let inflight: Promise<HealthResult> | null = null;

async function runCheck(c: Config): Promise<HealthResult> {
  const checkedAt = new Date().toISOString();
  try {
    await smtp(c).verify();
    const client = imap(c);
    await client.connect();
    await client.logout();
  } catch (e) {
    return { state: "RED", ...describe(e), checkedAt };
  }
  // Login works. Now check that incoming mail is really being collected.
  if (poll.lastError) {
    return { state: "AMBER", ...poll.lastError, checkedAt };
  }
  const lastGood = poll.lastOkAt ?? poll.startedAt;
  if (lastGood && Date.now() - lastGood > 5 * 60 * 1000) {
    return {
      state: "AMBER",
      reason: "Incoming email has not been checked for over 5 minutes.",
      fix: "Sikia keeps trying. If this stays, restart the server.",
      checkedAt,
    };
  }
  return { state: "GREEN", checkedAt };
}

async function health(): Promise<HealthResult> {
  const c = config();
  if (!c) {
    return {
      state: "AMBER",
      configured: false,
      reason: "Not set up yet.",
      fix: "Add the mailbox address and app password to the settings file.",
      checkedAt: new Date().toISOString(),
    };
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
      poll.lastError = null;
    } catch (e) {
      poll.lastError = describe(e);
      log.error(e, "Email check failed: " + poll.lastError.reason);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 3000);
  setInterval(tick, 30_000);
  if (!config()) log.info("Email is not set up yet. Fill in EMAIL_USER and EMAIL_APP_PASSWORD in the .env file.");
}
`);

write("apps/api/src/health.ts", String.raw`
import type { FastifyInstance } from "fastify";
import { prisma } from "./db.js";
import { connectors } from "./connectors/registry.js";
import type { Connector, HealthResult } from "./connectors/types.js";
import { requireAuth } from "./auth/guard.js";

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

async function checkDatabase(): Promise<HealthResult & { name: string }> {
  const checkedAt = new Date().toISOString();
  try {
    await withTimeout(prisma.$queryRawUnsafe("SELECT 1"), 3000);
    return { name: "Database", state: "GREEN", checkedAt };
  } catch {
    return {
      name: "Database",
      state: "RED",
      reason: "The database is not answering. Nothing new can be saved.",
      fix: "Start the database (open Docker Desktop, then run start-sikia.cmd).",
      checkedAt,
    };
  }
}

// One channel's trouble never reaches another: each check has its own time limit
// and its own safety net.
async function checkChannel(c: Connector): Promise<HealthResult & { channel: string }> {
  try {
    const r = await withTimeout(c.healthCheck(), 8000);
    return { channel: c.channel, ...r };
  } catch {
    return {
      channel: c.channel,
      state: "RED",
      reason: "The health check did not answer in time.",
      fix: "Sikia checks again in a few seconds.",
      checkedAt: new Date().toISOString(),
    };
  }
}

export async function registerHealthRoute(app: FastifyInstance) {
  app.get("/channels/health", { preHandler: requireAuth("SUPERVISOR", "ADMIN") }, async () => {
    const [database, ...channels] = await Promise.all([checkDatabase(), ...connectors.map(checkChannel)]);
    return { system: [database], channels };
  });
}
`);

// ------------------------------------------------------------ web

write("apps/web/src/ChannelPanel.tsx", String.raw`
import { useEffect, useState } from "react";

type Item = {
  name?: string;
  channel?: string;
  state: "GREEN" | "AMBER" | "RED";
  reason?: string;
  fix?: string;
  configured?: boolean;
  checkedAt: string;
};

type Payload = { system: Item[]; channels: Item[] };

const CHANNEL_NAMES: Record<string, string> = {
  VOICE: "Voice",
  WHATSAPP: "WhatsApp",
  MESSENGER: "Messenger",
  INSTAGRAM: "Instagram",
  EMAIL: "Email",
  SMS: "SMS",
};

const nameOf = (i: Item) => (i.channel ? CHANNEL_NAMES[i.channel] ?? i.channel : i.name ?? "");

function ago(iso: string, now: number) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return s + " seconds ago";
  const m = Math.round(s / 60);
  if (m < 60) return m + (m === 1 ? " minute ago" : " minutes ago");
  return "over an hour ago";
}

const tone = (i: Item) => (i.state === "GREEN" ? "green" : i.state === "RED" ? "red" : "amber");
const statusWord = (i: Item) => (i.state === "GREEN" ? "Working" : i.state === "RED" ? "Down" : "Needs attention");

function Row({ item, now }: { item: Item; now: number }) {
  return (
    <li className="hp-row">
      <span className={"hp-dot " + tone(item)} aria-hidden="true" />
      <div className="hp-main">
        <div className="hp-line">
          <b>{nameOf(item)}</b>
          <span className={"hp-status " + tone(item)}>{statusWord(item)}</span>
        </div>
        {item.reason && <div className="hp-reason">{item.reason}</div>}
        {item.fix && <div className="hp-fix">What to do: {item.fix}</div>}
        <div className="hp-time">Checked {ago(item.checkedAt, now)}</div>
      </div>
    </li>
  );
}

export default function ChannelPanel() {
  const [data, setData] = useState<Payload | null>(null);
  const [fetchedAt, setFetchedAt] = useState<string>("");
  const [unreachable, setUnreachable] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    let stop = false;
    const load = () =>
      fetch("/api/channels/health")
        .then(async (r) => {
          if (stop) return;
          if (r.status === 401 || r.status === 403) {
            setSignedOut(true);
            return;
          }
          if (!r.ok) throw new Error(String(r.status));
          const d = await r.json();
          if (stop) return;
          setData(d);
          setFetchedAt(new Date().toISOString());
          setUnreachable(false);
          setSignedOut(false);
        })
        .catch(() => {
          if (!stop) setUnreachable(true);
        });
    load();
    const t = setInterval(load, 10000);
    const c = setInterval(() => setNow(Date.now()), 5000);
    return () => {
      stop = true;
      clearInterval(t);
      clearInterval(c);
    };
  }, []);

  const setUp = data ? data.channels.filter((c) => c.configured !== false) : [];
  const notSetUp = data ? data.channels.filter((c) => c.configured === false) : [];
  const all = data ? [...data.system, ...setUp] : [];
  const reds = all.filter((i) => i.state === "RED").length + (unreachable ? 1 : 0);
  const ambers = all.filter((i) => i.state === "AMBER").length;

  let summary = "Everything that is set up is working.";
  let summaryTone = "green";
  if (reds > 0) {
    summary = reds === 1 ? "1 thing is down and needs attention now." : reds + " things are down and need attention now.";
    summaryTone = "red";
  } else if (ambers > 0) {
    summary = ambers === 1 ? "1 thing needs a look." : ambers + " things need a look.";
    summaryTone = "amber";
  }

  return (
    <section aria-label="Channel health">
      <h2>Channel health</h2>

      {signedOut && <p className="problem">Your session has ended. Reload the page to sign in again.</p>}
      {!data && !unreachable && !signedOut && <p className="muted">Loading…</p>}

      {(data || unreachable) && (
        <p className={"hp-summary " + summaryTone} role="status">
          {unreachable ? "Cannot reach the Sikia server." : summary}
        </p>
      )}

      <ul className="hp-list">
        {unreachable && (
          <Row
            now={now}
            item={{
              name: "Sikia server",
              state: "RED",
              reason: "This page cannot reach the Sikia server, so the status below may be out of date.",
              fix: "Check that the server window is open. This page reconnects by itself.",
              checkedAt: new Date(now).toISOString(),
            }}
          />
        )}
        {data && data.system.map((i) => <Row key={i.name} item={i} now={now} />)}
        {data && setUp.map((i) => <Row key={i.channel} item={i} now={now} />)}
      </ul>

      {unreachable && fetchedAt && (
        <p className="muted hp-stale">Last known status was received {ago(fetchedAt, now)}.</p>
      )}

      {notSetUp.length > 0 && (
        <p className="hp-notset">
          <span className="hp-dot grey" aria-hidden="true" />
          <span>
            <b>Not set up yet:</b> {notSetUp.map(nameOf).join(", ")}
          </span>
        </p>
      )}
    </section>
  );
}
`);

{
  const cssPath = full("apps/web/src/styles.css");
  const marker = "/* --- channel health panel --- */";
  let css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";
  if (css.includes(marker)) {
    console.log("skipped apps/web/src/styles.css (already updated)");
  } else {
    css += String.raw`

/* --- channel health panel --- */
.hp-summary { margin: 0 0 12px; padding: 8px 12px; border-radius: 6px; font-weight: 600; }
.hp-summary.green { background: rgba(27, 127, 75, 0.12); color: #1B7F4B; }
.hp-summary.amber { background: rgba(176, 122, 16, 0.14); color: #8a5f0c; }
.hp-summary.red { background: rgba(179, 52, 43, 0.12); color: #B3342B; }
.hp-list { list-style: none; margin: 0; padding: 0; background: var(--surface, #fff); border: 1px solid var(--line, #d5dedb); border-radius: 8px; }
.hp-list:empty { display: none; }
.hp-row { display: flex; gap: 12px; padding: 12px 16px; border-bottom: 1px solid var(--line, #d5dedb); }
.hp-row:last-child { border-bottom: 0; }
.hp-dot { flex: none; width: 10px; height: 10px; margin-top: 6px; border-radius: 50%; background: #8a9a96; }
.hp-dot.green { background: #1B7F4B; }
.hp-dot.amber { background: #B07A10; }
.hp-dot.red { background: #B3342B; }
.hp-dot.grey { background: #8a9a96; }
.hp-main { min-width: 0; flex: 1; }
.hp-line { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; }
.hp-status { font-size: 14px; font-weight: 600; }
.hp-status.green { color: #1B7F4B; }
.hp-status.amber { color: #8a5f0c; }
.hp-status.red { color: #B3342B; }
.hp-reason { margin-top: 2px; overflow-wrap: anywhere; }
.hp-fix { margin-top: 2px; font-size: 14px; color: var(--muted, #5b6b68); overflow-wrap: anywhere; }
.hp-time { margin-top: 4px; font-size: 12px; color: var(--muted, #5b6b68); }
.hp-stale { font-size: 13px; margin: 8px 0 0; }
.hp-notset { display: flex; gap: 12px; align-items: flex-start; margin: 12px 4px 0; color: var(--muted, #5b6b68); }
.hp-notset .hp-dot { margin-top: 5px; }
`;
    fs.writeFileSync(cssPath, css);
    console.log("updated apps/web/src/styles.css");
  }
}

// ------------------------------------------------------------ edits to existing files

// server.ts: use the new health route
{
  const rel = "apps/api/src/server.ts";
  const p = full(rel);
  let s = fs.readFileSync(p, "utf8");
  if (s.includes("registerHealthRoute")) {
    console.log("skipped " + rel + " (already updated)");
  } else {
    const block = /app\.get\("\/channels\/health"[\s\S]*?\r?\n\}\);\r?\n/;
    if (!block.test(s)) {
      console.log("!! Could not update " + rel + " automatically. Tell Claude: the /channels/health block was not found.");
    } else {
      s = s.replace(block, () => "await registerHealthRoute(app);\n");
      s = s.replace('import { requireAuth } from "./auth/guard.js";', () => 'import { requireAuth } from "./auth/guard.js";\nimport { registerHealthRoute } from "./health.js";');
      fs.writeFileSync(p, s);
      console.log("updated " + rel);
    }
  }
}

// App.tsx: swap the old channel list for the new panel
{
  const rel = "apps/web/src/App.tsx";
  const p = full(rel);
  let s = fs.readFileSync(p, "utf8");
  if (s.includes("<ChannelPanel")) {
    console.log("skipped " + rel + " (already updated)");
  } else {
    const section = /<section aria-label="Channel health">[\s\S]*?<\/section>/;
    if (!section.test(s)) {
      console.log("!! Could not update " + rel + " automatically. Tell Claude: the Channel health section was not found.");
    } else {
      s = s.replace(section, () => "<ChannelPanel />");
      s = s.replace(/^(import [^\n]*\n)/, (m) => m + 'import ChannelPanel from "./ChannelPanel";\n');
      // remove the old, now unused, fetch and type (harmless if not found)
      s = s.replace(/\r?\n[ \t]*const channels = useApi<[^\n]*\n/, "\n");
      s = s.replace(/type Channel = \{[\s\S]*?\r?\n\};\r?\n(\r?\n)?/, "");
      fs.writeFileSync(p, s);
      console.log("updated " + rel);
    }
  }
}

console.log(`
Done. Now:

  1. Restart the API (Ctrl+C in its window, then npm run api).
     The web app reloads by itself.
  2. Sign in as supervisor@demo.test and look at Channel health.

To see it tell the truth, try this: stop the database in Docker Desktop
(Containers, sikia, press Stop) and watch the panel say so within 10 seconds.
Press Start again and it recovers by itself.
`);
