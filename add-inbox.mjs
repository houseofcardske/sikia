// Sikia: adds the agent inbox (list, read, take, reply, resolve) and a retrying outbox.
// Run from the "sikia" folder (the one that contains docker-compose.yml):
//   node add-inbox.mjs
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
if (!fs.existsSync(path.join(root, "apps", "api", "src", "auth", "guard.ts"))) {
  console.error("Run this from the sikia folder, after the login step is done (add-auth.mjs).");
  process.exit(1);
}

function write(rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content.replace(/^\n/, ""));
  console.log("wrote   " + rel);
}

// ------------------------------------------------------------------ API

write("apps/api/src/inbox.ts", String.raw`
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "./db.js";
import { connectors } from "./connectors/registry.js";
import { requireAuth, currentUser, type AuthUser } from "./auth/guard.js";

const MAX_ATTEMPTS = 5;

type Target = { id: string; channel: string; contact: { email: string | null; phone: string | null } };

/** Where a message goes: email address for EMAIL, phone number for everything else. */
function addressFor(c: Target): string | null {
  return c.channel === "EMAIL" ? c.contact.email : c.contact.phone;
}

/**
 * Tries to send one saved message. The message is already in the database, so a
 * failure never loses it: it is marked FAILED and the outbox retries it later.
 */
async function deliver(messageId: string, convo: Target, body: string, attemptsSoFar: number) {
  const to = addressFor(convo);
  const connector = connectors.find((c) => c.channel === convo.channel);
  try {
    if (!to) throw new Error("This contact has no " + (convo.channel === "EMAIL" ? "email address" : "phone number"));
    if (!connector) throw new Error(convo.channel + " is not set up");
    await connector.send(to, body);
    return prisma.message.update({
      where: { id: messageId },
      data: { delivery: "SENT", attempts: attemptsSoFar + 1, nextAttemptAt: null },
    });
  } catch {
    const attempts = attemptsSoFar + 1;
    // No address means retrying cannot help, so stop straight away.
    const giveUp = !to || attempts >= MAX_ATTEMPTS;
    const waitMins = Math.pow(2, attempts);
    return prisma.message.update({
      where: { id: messageId },
      data: {
        delivery: "FAILED",
        attempts: giveUp ? MAX_ATTEMPTS : attempts,
        nextAttemptAt: giveUp ? null : new Date(Date.now() + waitMins * 60 * 1000),
      },
    });
  }
}

/** Runs every 30 seconds. Retries failed messages, waiting longer after each failure. */
export function startOutbox(log: FastifyBaseLogger) {
  const tick = async () => {
    try {
      const due = await prisma.message.findMany({
        where: {
          direction: "OUTBOUND",
          delivery: "FAILED",
          attempts: { lt: MAX_ATTEMPTS },
          nextAttemptAt: { lte: new Date() },
        },
        include: { conversation: { include: { contact: true } } },
        take: 20,
      });
      for (const m of due) {
        await deliver(m.id, m.conversation, m.body, m.attempts);
      }
      if (due.length > 0) log.info("Outbox retried " + due.length + " message(s)");
    } catch (e) {
      log.error(e, "Outbox run failed");
    }
  };
  setInterval(tick, 30_000);
}

function canSee(user: AuthUser, agentId: string | null) {
  return user.role !== "AGENT" || agentId === null || agentId === user.id;
}

const replyBody = z.object({ body: z.string().trim().min(1).max(4000) });

export async function registerInboxRoutes(app: FastifyInstance) {
  // The list. Agents see their own conversations plus unassigned ones.
  app.get("/inbox", { preHandler: requireAuth() }, async (req) => {
    const user = currentUser(req);
    const show = (req.query as { show?: string }).show === "resolved" ? "resolved" : "open";
    const rows = await prisma.conversation.findMany({
      where: {
        tenantId: user.tenantId,
        status: show === "resolved" ? "RESOLVED" : { in: ["OPEN", "PENDING"] },
        ...(user.role === "AGENT" ? { OR: [{ agentId: user.id }, { agentId: null }] } : {}),
      },
      include: {
        contact: { select: { name: true, company: true } },
        agent: { select: { name: true } },
        messages: { orderBy: { createdAt: "desc" }, take: 1 },
      },
    });
    const items = rows
      .map((c) => ({
        id: c.id,
        channel: c.channel,
        status: c.status,
        queue: c.queue,
        contact: c.contact,
        agentName: c.agent?.name ?? null,
        mine: c.agentId === user.id,
        unassigned: c.agentId === null,
        lastMessage: c.messages[0]?.body ?? null,
        lastAt: (c.messages[0]?.createdAt ?? c.openedAt).toISOString(),
      }))
      .sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
    return { conversations: items };
  });

  // One conversation with all its messages, oldest first.
  app.get("/inbox/:id", { preHandler: requireAuth() }, async (req, reply) => {
    const user = currentUser(req);
    const { id } = req.params as { id: string };
    const c = await prisma.conversation.findFirst({
      where: { id, tenantId: user.tenantId },
      include: {
        contact: true,
        agent: { select: { name: true } },
        messages: { orderBy: { createdAt: "asc" } },
      },
    });
    if (!c || !canSee(user, c.agentId)) return reply.code(404).send({ error: "Conversation not found." });
    return {
      conversation: {
        id: c.id,
        channel: c.channel,
        status: c.status,
        contact: { name: c.contact.name, company: c.contact.company, email: c.contact.email, phone: c.contact.phone },
        agentName: c.agent?.name ?? null,
        mine: c.agentId === user.id,
        unassigned: c.agentId === null,
        messages: c.messages.map((m) => ({
          id: m.id,
          direction: m.direction,
          body: m.body,
          delivery: m.delivery,
          attempts: m.attempts,
          createdAt: m.createdAt.toISOString(),
        })),
      },
    };
  });

  // Take an unassigned conversation. If two agents click together, only one wins.
  app.post("/inbox/:id/take", { preHandler: requireAuth() }, async (req, reply) => {
    const user = currentUser(req);
    const { id } = req.params as { id: string };
    const res = await prisma.conversation.updateMany({
      where: { id, tenantId: user.tenantId, agentId: null },
      data: { agentId: user.id },
    });
    if (res.count === 0) return reply.code(409).send({ error: "Someone else already took this conversation." });
    return { ok: true };
  });

  // Reply. The message is saved first, then sent, so it is never lost.
  app.post("/inbox/:id/reply", { preHandler: requireAuth() }, async (req, reply) => {
    const user = currentUser(req);
    const { id } = req.params as { id: string };
    const parsed = replyBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Type a message first." });

    const c = await prisma.conversation.findFirst({
      where: { id, tenantId: user.tenantId },
      include: { contact: true },
    });
    if (!c || !canSee(user, c.agentId)) return reply.code(404).send({ error: "Conversation not found." });
    if (c.channel === "VOICE") return reply.code(400).send({ error: "Voice calls are answered on the phone, not by typing." });
    if (c.agentId && c.agentId !== user.id && user.role === "AGENT") {
      return reply.code(403).send({ error: "This conversation belongs to another agent." });
    }

    if (!c.agentId) {
      await prisma.conversation.updateMany({ where: { id, agentId: null }, data: { agentId: user.id } });
    }
    if (c.status === "RESOLVED") {
      await prisma.conversation.update({ where: { id }, data: { status: "OPEN", closedAt: null } });
    }

    const saved = await prisma.message.create({
      data: { conversationId: id, direction: "OUTBOUND", body: parsed.data.body, delivery: "QUEUED" },
    });
    const done = await deliver(saved.id, c, parsed.data.body, 0);
    return { message: { id: done.id, delivery: done.delivery, attempts: done.attempts } };
  });

  // Close the conversation.
  app.post("/inbox/:id/resolve", { preHandler: requireAuth() }, async (req, reply) => {
    const user = currentUser(req);
    const { id } = req.params as { id: string };
    const c = await prisma.conversation.findFirst({ where: { id, tenantId: user.tenantId } });
    if (!c || !canSee(user, c.agentId)) return reply.code(404).send({ error: "Conversation not found." });
    await prisma.conversation.update({
      where: { id },
      data: { status: "RESOLVED", closedAt: new Date(), agentId: c.agentId ?? user.id },
    });
    return { ok: true };
  });
}
`);

// ------------------------------------------------------------------ Web

write("apps/web/src/Inbox.tsx", String.raw`
import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

type Item = {
  id: string;
  channel: string;
  status: string;
  contact: { name: string; company: string | null };
  agentName: string | null;
  mine: boolean;
  unassigned: boolean;
  lastMessage: string | null;
  lastAt: string;
};

type Msg = { id: string; direction: "INBOUND" | "OUTBOUND"; body: string; delivery: string; attempts: number; createdAt: string };

type Thread = {
  id: string;
  channel: string;
  status: string;
  contact: { name: string; company: string | null; email: string | null; phone: string | null };
  agentName: string | null;
  mine: boolean;
  unassigned: boolean;
  messages: Msg[];
};

const CHANNEL_NAMES: Record<string, string> = {
  VOICE: "Voice",
  WHATSAPP: "WhatsApp",
  MESSENGER: "Messenger",
  INSTAGRAM: "Instagram",
  EMAIL: "Email",
  SMS: "SMS",
};

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

async function call(path: string, init?: RequestInit) {
  const r = await fetch("/api" + path, init);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error ?? "Something went wrong. Please try again.");
  return d;
}

function deliveryText(m: Msg) {
  if (m.direction === "INBOUND") return "";
  if (m.delivery === "SENT" || m.delivery === "DELIVERED") return "Sent";
  if (m.delivery === "QUEUED") return "Sending…";
  return m.attempts >= 5 ? "Not sent. Check the contact details." : "Not sent yet. Sikia will keep trying.";
}

export default function Inbox() {
  const [show, setShow] = useState<"open" | "resolved">("open");
  const [items, setItems] = useState<Item[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [thread, setThread] = useState<Thread | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);

  const loadList = useCallback(() => {
    call("/inbox?show=" + show)
      .then((d) => setItems(d.conversations))
      .catch((e: Error) => setError(e.message));
  }, [show]);

  const loadThread = useCallback((id: string) => {
    call("/inbox/" + id)
      .then((d) => setThread(d.conversation))
      .catch((e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    loadList();
    const t = setInterval(loadList, 10000);
    return () => clearInterval(t);
  }, [loadList]);

  useEffect(() => {
    if (!selected) return;
    loadThread(selected);
    const t = setInterval(() => loadThread(selected), 5000);
    return () => clearInterval(t);
  }, [selected, loadThread]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [thread?.messages.length]);

  async function act(path: string, body?: unknown) {
    setBusy(true);
    setError("");
    try {
      await call(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      if (selected) loadThread(selected);
      loadList();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    if (!selected || !draft.trim()) return;
    const text = draft;
    setDraft("");
    await act("/inbox/" + selected + "/reply", { body: text });
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      send();
    }
  }

  const canType = thread && thread.channel !== "VOICE" && thread.status !== "RESOLVED";

  return (
    <main className="inbox">
      <section className="inbox-list" aria-label="Conversations">
        <div className="inbox-tabs">
          <button className={show === "open" ? "on" : ""} onClick={() => { setShow("open"); setSelected(null); setThread(null); }}>Open</button>
          <button className={show === "resolved" ? "on" : ""} onClick={() => { setShow("resolved"); setSelected(null); setThread(null); }}>Resolved</button>
        </div>
        {!items && !error && <p className="muted pad">Loading…</p>}
        {items && items.length === 0 && (
          <p className="muted pad">{show === "open" ? "No open conversations. New messages will appear here." : "Nothing resolved yet."}</p>
        )}
        {items?.map((c) => (
          <button key={c.id} className={"inbox-row" + (selected === c.id ? " sel" : "")} onClick={() => { setSelected(c.id); setThread(null); setError(""); }}>
            <span className="row-top">
              <b>{c.contact.name}</b>
              <span className="muted">{when(c.lastAt)}</span>
            </span>
            <span className="row-mid">
              <span className="chip">{CHANNEL_NAMES[c.channel] ?? c.channel}</span>
              {c.unassigned && <span className="chip warn">Unassigned</span>}
              {c.mine && <span className="chip">Yours</span>}
              {!c.mine && !c.unassigned && c.agentName && <span className="chip">{c.agentName}</span>}
            </span>
            <span className="row-last muted">{c.lastMessage ?? "Phone call"}</span>
          </button>
        ))}
      </section>

      <section className="inbox-thread" aria-label="Conversation">
        {error && <p className="problem pad" role="alert">{error}</p>}
        {!selected && <p className="muted pad">Pick a conversation on the left.</p>}
        {selected && !thread && !error && <p className="muted pad">Loading…</p>}
        {thread && (
          <>
            <header className="thread-head">
              <div>
                <h2>{thread.contact.name}</h2>
                <p className="muted">
                  {[thread.contact.company, CHANNEL_NAMES[thread.channel], thread.channel === "EMAIL" ? thread.contact.email : thread.contact.phone]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
              <div className="thread-actions">
                {thread.unassigned && <button className="btn" disabled={busy} onClick={() => act("/inbox/" + thread.id + "/take")}>Take this conversation</button>}
                {thread.status !== "RESOLVED" && <button className="btn quiet" disabled={busy} onClick={() => act("/inbox/" + thread.id + "/resolve")}>Resolve</button>}
              </div>
            </header>

            <div className="thread-body">
              {thread.messages.length === 0 && (
                <p className="muted">{thread.channel === "VOICE" ? "This was a phone call. Call details are on the dashboard." : "No messages yet."}</p>
              )}
              {thread.messages.map((m) => (
                <div key={m.id} className={"bubble " + (m.direction === "OUTBOUND" ? "out" : "in")}>
                  <p>{m.body}</p>
                  <span className={"meta" + (m.delivery === "FAILED" ? " bad" : "")}>
                    {when(m.createdAt)} {deliveryText(m) && "· " + deliveryText(m)}
                  </span>
                </div>
              ))}
              <div ref={endRef} />
            </div>

            {canType && (
              <div className="composer">
                <label htmlFor="reply" className="sr">Your reply</label>
                <textarea id="reply" rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey} placeholder="Type your reply" />
                <div className="composer-row">
                  <span className="muted">Ctrl + Enter to send</span>
                  <button className="btn send" disabled={busy || !draft.trim()} onClick={send}>Send</button>
                </div>
              </div>
            )}
            {thread.status === "RESOLVED" && <p className="muted pad">Resolved. Sending a reply will reopen it.</p>}
          </>
        )}
      </section>
    </main>
  );
}
`);

// styles, appended once
{
  const cssPath = path.join(root, "apps/web/src/styles.css");
  const marker = "/* --- agent inbox --- */";
  let css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";
  if (css.includes(marker)) {
    console.log("skipped apps/web/src/styles.css (already updated)");
  } else {
    css += String.raw`

/* --- agent inbox --- */
.tabs { max-width: 1100px; margin: 0 auto; padding: 8px 16px 0; display: flex; gap: 8px; }
.tabs button { background: transparent; border: 0; border-bottom: 3px solid transparent; padding: 8px 4px; margin-right: 12px; font: inherit; font-weight: 600; color: var(--muted, #5b6b68); cursor: pointer; }
.tabs button.on { color: var(--teal, #0F6B5C); border-bottom-color: var(--teal, #0F6B5C); }
.page { max-width: 1100px; margin: 0 auto; padding: 16px; }
.pad { padding: 12px 16px; margin: 0; }
.muted { color: var(--muted, #5b6b68); }
.problem { color: var(--red, #b42318); }
.sr { position: absolute; left: -9999px; }
.inbox { max-width: 1100px; margin: 0 auto; padding: 16px; display: grid; grid-template-columns: minmax(260px, 340px) minmax(0, 1fr); gap: 16px; align-items: start; }
.inbox-list, .inbox-thread { background: var(--surface, #fff); border: 1px solid var(--line, #d5dedb); border-radius: 8px; min-width: 0; }
.inbox-tabs { display: flex; border-bottom: 1px solid var(--line, #d5dedb); }
.inbox-tabs button { flex: 1; background: transparent; border: 0; padding: 10px; font: inherit; font-weight: 600; color: var(--muted, #5b6b68); cursor: pointer; }
.inbox-tabs button.on { color: var(--teal, #0F6B5C); box-shadow: inset 0 -3px 0 var(--teal, #0F6B5C); }
.inbox-row { display: flex; flex-direction: column; gap: 4px; width: 100%; text-align: left; background: transparent; border: 0; border-bottom: 1px solid var(--line, #d5dedb); padding: 12px 16px; font: inherit; color: inherit; cursor: pointer; }
.inbox-row.sel { background: rgba(15, 107, 92, 0.1); }
.inbox-row:focus-visible { outline: 2px solid var(--teal, #0F6B5C); outline-offset: -2px; }
.row-top { display: flex; justify-content: space-between; gap: 8px; }
.row-top .muted { font-size: 12px; white-space: nowrap; }
.row-mid { display: flex; flex-wrap: wrap; gap: 6px; }
.row-last { font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: rgba(15, 107, 92, 0.12); color: var(--teal, #0F6B5C); }
.chip.warn { background: rgba(176, 122, 16, 0.15); color: #8a5f0c; }
.thread-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px; padding: 16px; border-bottom: 1px solid var(--line, #d5dedb); }
.thread-head h2 { margin: 0 0 2px; font-size: 20px; }
.thread-head p { margin: 0; }
.thread-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.thread-actions .btn { width: auto; }
.thread-body { display: flex; flex-direction: column; gap: 10px; padding: 16px; min-height: 220px; max-height: 50vh; overflow-y: auto; }
.bubble { max-width: 80%; padding: 10px 12px; border-radius: 10px; }
.bubble p { margin: 0 0 4px; white-space: pre-wrap; overflow-wrap: anywhere; }
.bubble.in { align-self: flex-start; background: rgba(120, 140, 135, 0.18); }
.bubble.out { align-self: flex-end; background: rgba(15, 107, 92, 0.16); }
.meta { font-size: 12px; color: var(--muted, #5b6b68); }
.meta.bad { color: var(--red, #b42318); font-weight: 600; }
.composer { border-top: 1px solid var(--line, #d5dedb); padding: 12px 16px 16px; }
.composer textarea { width: 100%; padding: 10px 12px; border: 1px solid var(--line, #d5dedb); border-radius: 6px; font: inherit; resize: vertical; background: var(--surface, #fff); color: inherit; }
.composer textarea:focus { outline: 2px solid var(--teal, #0F6B5C); outline-offset: 1px; }
.composer-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-top: 8px; }
.btn.send { width: auto; padding: 8px 24px; }
@media (max-width: 760px) {
  .inbox { grid-template-columns: minmax(0, 1fr); }
  .bubble { max-width: 92%; }
}
`;
    fs.writeFileSync(cssPath, css);
    console.log("updated apps/web/src/styles.css");
  }
}

// ------------------------------------------------------------------ patches to existing files

function patch(rel, steps) {
  const p = path.join(root, rel);
  let s = fs.readFileSync(p, "utf8");
  let changed = false;
  for (const [find, replaceWith, label] of steps) {
    if (s.includes(replaceWith.trim().split("\n")[0]) && label === "once") continue;
    if (typeof find === "string" ? s.includes(find) : find.test(s)) {
      s = s.replace(find, replaceWith);
      changed = true;
    } else {
      console.log("!! Could not update " + rel + " automatically (" + (label || "step") + ").");
      return false;
    }
  }
  if (changed) {
    fs.writeFileSync(p, s);
    console.log("updated " + rel);
  } else {
    console.log("skipped " + rel + " (already updated)");
  }
  return true;
}

{
  const p = path.join(root, "apps/api/src/server.ts");
  const s = fs.readFileSync(p, "utf8");
  if (s.includes("registerInboxRoutes")) {
    console.log("skipped apps/api/src/server.ts (already updated)");
  } else {
    patch("apps/api/src/server.ts", [
      ['import { requireAuth } from "./auth/guard.js";', 'import { requireAuth } from "./auth/guard.js";\nimport { registerInboxRoutes, startOutbox } from "./inbox.js";', "import"],
      ["await registerRoutes(app);", "await registerRoutes(app);\nawait registerInboxRoutes(app);\nstartOutbox(app.log);", "register"],
    ]);
  }
}

{
  const p = path.join(root, "apps/web/src/Gate.tsx");
  const s = fs.readFileSync(p, "utf8");
  if (s.includes("import Inbox")) {
    console.log("skipped apps/web/src/Gate.tsx (already updated)");
  } else {
    patch("apps/web/src/Gate.tsx", [
      ['import Login from "./Login";', 'import Login from "./Login";\nimport Inbox from "./Inbox";', "import"],
      [
        /function AgentHome\(\) \{[\s\S]*?\n\}\n/,
        [
          "function Body({ role }: { role: Role }) {",
          '  const [tab, setTab] = useState<"dash" | "inbox">(role === "AGENT" ? "inbox" : "dash");',
          '  if (role === "AGENT") return <Inbox />;',
          "  return (",
          "    <>",
          '      <div className="tabs">',
          '        <button className={tab === "dash" ? "on" : ""} onClick={() => setTab("dash")}>Dashboard</button>',
          '        <button className={tab === "inbox" ? "on" : ""} onClick={() => setTab("inbox")}>Inbox</button>',
          "      </div>",
          '      {tab === "dash" ? <App /> : <Inbox />}',
          "    </>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "agent home",
      ],
      ['{me.role === "AGENT" ? <AgentHome /> : <App />}', "<Body role={me.role} />", "body"],
    ]);
  }
}

console.log(`
Done. Now:

  1. Stop the API (Ctrl+C in its terminal) and start it again:  npm run api
     The web app reloads by itself.
  2. Sign in as agent@demo.test (password Sikia-demo-2026) to see the agent view.
     Sign in as supervisor@demo.test to see Dashboard and Inbox tabs.
`);
