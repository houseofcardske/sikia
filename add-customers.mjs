// Sikia: customer list screen. Search customers, see everything about one customer in one place
// (calls, chats, emails, deals, M-Pesa payments), add a customer and edit details.
// Run from the "sikia" folder (the one that contains docker-compose.yml):
//   node add-customers.mjs
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
if (!fs.existsSync(path.join(root, "apps", "api", "src", "agents.ts"))) {
  console.error("Run this from the sikia folder, after the agents step is done (add-agents.mjs).");
  process.exit(1);
}

const full = (rel) => path.join(root, rel);
function write(rel, content) {
  fs.mkdirSync(path.dirname(full(rel)), { recursive: true });
  fs.writeFileSync(full(rel), content.replace(/^\n/, ""));
  console.log("wrote   " + rel);
}

// ------------------------------------------------------------ API

write("apps/api/src/customers.ts", String.raw`
import type { FastifyInstance } from "fastify";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "./db.js";
import { requireAuth, currentUser } from "./auth/guard.js";

const emptyOr = <T extends z.ZodTypeAny>(inner: T) => z.union([z.literal(""), inner]);

const fields = {
  name: z.string().trim().min(1, "Enter the customer's name.").max(100),
  company: z.string().trim().max(100).optional(),
  phone: z.string().trim().max(30).optional(),
  email: emptyOr(z.string().trim().email("That email address does not look right.").max(120)).optional(),
};
const createBody = z.object(fields);
const editBody = z.object({ ...fields, name: fields.name.optional() });

/** Empty text becomes "nothing"; missing stays missing so edits only change what was sent. */
const clean = (v: string | undefined) => (v === undefined ? undefined : v.trim() === "" ? null : v.trim());

export async function registerCustomerRoutes(app: FastifyInstance) {
  // Search and list. Any signed-in user.
  app.get("/customers", { preHandler: requireAuth() }, async (req) => {
    const { tenantId } = currentUser(req);
    const q = String((req.query as { q?: string }).q ?? "").trim().slice(0, 100);
    const where: Prisma.ContactWhereInput = {
      tenantId,
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: "insensitive" } },
              { company: { contains: q, mode: "insensitive" } },
              { email: { contains: q, mode: "insensitive" } },
              { phone: { contains: q } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.contact.findMany({
        where,
        orderBy: { name: "asc" },
        take: 60,
        include: {
          _count: { select: { conversations: true } },
          conversations: { orderBy: { openedAt: "desc" }, take: 1, select: { channel: true, openedAt: true } },
        },
      }),
      prisma.contact.count({ where }),
    ]);
    return {
      total,
      customers: rows.map((c) => ({
        id: c.id,
        name: c.name,
        company: c.company,
        phone: c.phone,
        email: c.email,
        conversationCount: c._count.conversations,
        lastChannel: c.conversations[0]?.channel ?? null,
        lastContactAt: c.conversations[0]?.openedAt.toISOString() ?? null,
      })),
    };
  });

  // One customer with everything about them, newest first.
  app.get("/customers/:id", { preHandler: requireAuth() }, async (req, reply) => {
    const { tenantId } = currentUser(req);
    const { id } = req.params as { id: string };
    const c = await prisma.contact.findFirst({
      where: { id, tenantId },
      include: {
        conversations: {
          orderBy: { openedAt: "desc" },
          take: 30,
          include: {
            agent: { select: { name: true } },
            messages: { orderBy: { createdAt: "asc" } },
            calls: true,
          },
        },
        deals: { orderBy: { createdAt: "desc" } },
        payments: { orderBy: { receivedAt: "desc" } },
      },
    });
    if (!c) return reply.code(404).send({ error: "Customer not found." });
    return {
      customer: {
        id: c.id,
        name: c.name,
        company: c.company,
        phone: c.phone,
        email: c.email,
        createdAt: c.createdAt.toISOString(),
      },
      conversations: c.conversations.map((v) => ({
        id: v.id,
        channel: v.channel,
        status: v.status,
        subject: v.subject,
        disposition: v.disposition,
        openedAt: v.openedAt.toISOString(),
        agentName: v.agent?.name ?? null,
        calls: v.calls.map((k) => ({
          id: k.id,
          direction: k.direction,
          answered: k.answered,
          talkSecs: k.talkSecs,
          startedAt: k.startedAt.toISOString(),
        })),
        messages: v.messages.map((m) => ({
          id: m.id,
          direction: m.direction,
          body: m.body,
          createdAt: m.createdAt.toISOString(),
        })),
      })),
      deals: c.deals.map((d) => ({ id: d.id, title: d.title, valueKes: d.valueKes, stage: d.stage })),
      payments: c.payments.map((p) => ({
        id: p.id,
        amountKes: p.amountKes,
        mpesaCode: p.mpesaCode,
        receivedAt: p.receivedAt.toISOString(),
      })),
    };
  });

  // Add a customer.
  app.post("/customers", { preHandler: requireAuth() }, async (req, reply) => {
    const user = currentUser(req);
    const parsed = createBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "Check the details." });
    const b = parsed.data;
    const made = await prisma.contact.create({
      data: {
        tenantId: user.tenantId,
        name: b.name,
        company: clean(b.company) ?? null,
        phone: clean(b.phone) ?? null,
        email: clean(b.email) ?? null,
        tags: [],
      },
    });
    await prisma.eventLog.create({
      data: { tenantId: user.tenantId, actorId: user.id, action: "customer.created", entity: "Contact", entityId: made.id },
    });
    return { id: made.id };
  });

  // Change a customer's details.
  app.patch("/customers/:id", { preHandler: requireAuth() }, async (req, reply) => {
    const user = currentUser(req);
    const { id } = req.params as { id: string };
    const parsed = editBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "Check the details." });
    const found = await prisma.contact.findFirst({ where: { id, tenantId: user.tenantId } });
    if (!found) return reply.code(404).send({ error: "Customer not found." });
    const b = parsed.data;
    await prisma.contact.update({
      where: { id },
      data: {
        ...(b.name !== undefined ? { name: b.name } : {}),
        ...(b.company !== undefined ? { company: clean(b.company) } : {}),
        ...(b.phone !== undefined ? { phone: clean(b.phone) } : {}),
        ...(b.email !== undefined ? { email: clean(b.email) } : {}),
      },
    });
    await prisma.eventLog.create({
      data: { tenantId: user.tenantId, actorId: user.id, action: "customer.updated", entity: "Contact", entityId: id },
    });
    return { ok: true };
  });
}
`);

// ------------------------------------------------------------ web

write("apps/web/src/Customers.tsx", String.raw`
import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";

type Item = {
  id: string;
  name: string;
  company: string | null;
  phone: string | null;
  email: string | null;
  conversationCount: number;
  lastChannel: string | null;
  lastContactAt: string | null;
};

type Conv = {
  id: string;
  channel: string;
  status: string;
  subject: string | null;
  disposition: string | null;
  openedAt: string;
  agentName: string | null;
  calls: { id: string; direction: string; answered: boolean; talkSecs: number; startedAt: string }[];
  messages: { id: string; direction: "INBOUND" | "OUTBOUND"; body: string; createdAt: string }[];
};

type Detail = {
  customer: { id: string; name: string; company: string | null; phone: string | null; email: string | null; createdAt: string };
  conversations: Conv[];
  deals: { id: string; title: string; valueKes: number; stage: string }[];
  payments: { id: string; amountKes: number; mpesaCode: string; receivedAt: string }[];
};

type Values = { name: string; company: string; phone: string; email: string };

const CHANNEL_NAMES: Record<string, string> = {
  VOICE: "Voice", WHATSAPP: "WhatsApp", MESSENGER: "Messenger", INSTAGRAM: "Instagram", EMAIL: "Email", SMS: "SMS",
};
const STAGES: Record<string, string> = { LEAD: "Lead", CONTACTED: "Contacted", PROPOSAL: "Proposal", WON: "Won", LOST: "Lost" };
const STATUS: Record<string, string> = { OPEN: "Open", PENDING: "Waiting", RESOLVED: "Resolved" };

const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const kes = (n: number) => "KES " + n.toLocaleString("en-KE");
const mins = (s: number) => (s >= 60 ? Math.floor(s / 60) + "m " + (s % 60) + "s" : s + "s");

async function call(path: string, init?: RequestInit) {
  const r = await fetch("/api" + path, init);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error ?? "Something went wrong. Please try again.");
  return d;
}

function CustomerForm(props: { initial: Values; title: string; busy: boolean; error: string; onSave: (v: Values) => void; onCancel: () => void }) {
  const [v, setV] = useState<Values>(props.initial);
  const set = (k: keyof Values) => (e: React.ChangeEvent<HTMLInputElement>) => setV({ ...v, [k]: e.target.value });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    props.onSave(v);
  };
  return (
    <form className="cust-form" onSubmit={submit}>
      <h2>{props.title}</h2>
      <label htmlFor="c-name">Name</label>
      <input id="c-name" value={v.name} onChange={set("name")} required maxLength={100} autoFocus />
      <label htmlFor="c-company">Company (optional)</label>
      <input id="c-company" value={v.company} onChange={set("company")} maxLength={100} />
      <label htmlFor="c-phone">Phone (optional)</label>
      <input id="c-phone" value={v.phone} onChange={set("phone")} maxLength={30} placeholder="+254 7…" />
      <label htmlFor="c-email">Email (optional)</label>
      <input id="c-email" type="email" value={v.email} onChange={set("email")} maxLength={120} />
      {props.error && <p className="problem" role="alert">{props.error}</p>}
      <div className="cust-form-row">
        <button type="submit" className="btn" disabled={props.busy || !v.name.trim()}>{props.busy ? "Saving…" : "Save"}</button>
        <button type="button" className="btn quiet" onClick={props.onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function History({ conv }: { conv: Conv }) {
  const [open, setOpen] = useState(false);
  const title = conv.subject ?? conv.disposition ?? (conv.channel === "VOICE" ? "Phone call" : "Conversation");
  return (
    <li className="hist">
      <button className="hist-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="chip">{CHANNEL_NAMES[conv.channel] ?? conv.channel}</span>
        <span className="hist-title">{title}</span>
        <span className="muted hist-meta">{day(conv.openedAt)} · {conv.agentName ?? "Unassigned"} · {STATUS[conv.status] ?? conv.status}</span>
      </button>
      {open && (
        <div className="hist-body">
          {conv.calls.map((k) => (
            <p key={k.id} className="muted">
              {k.direction === "INBOUND" ? "Incoming" : "Outgoing"} call, {k.answered ? "answered, talk time " + mins(k.talkSecs) : "not answered"} · {when(k.startedAt)}
            </p>
          ))}
          {conv.messages.map((m) => (
            <div key={m.id} className={"bubble " + (m.direction === "OUTBOUND" ? "out" : "in")}>
              <p>{m.body}</p>
              <span className="meta">{when(m.createdAt)}</span>
            </div>
          ))}
          {conv.calls.length === 0 && conv.messages.length === 0 && <p className="muted">Nothing recorded in this conversation.</p>}
        </div>
      )}
    </li>
  );
}

export default function Customers() {
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  const [items, setItems] = useState<Item[] | null>(null);
  const [total, setTotal] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [mode, setMode] = useState<"view" | "edit" | "new">("view");
  const [error, setError] = useState("");
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const paneRef = useRef<HTMLElement | null>(null);

  // Wait a moment after typing before searching.
  useEffect(() => {
    const t = setTimeout(() => setTerm(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);

  const loadList = useCallback(() => {
    call("/customers?q=" + encodeURIComponent(term))
      .then((d) => {
        setItems(d.customers);
        setTotal(d.total);
        setError("");
      })
      .catch((e: Error) => setError(e.message));
  }, [term]);

  useEffect(() => {
    loadList();
  }, [loadList]);

  const loadDetail = useCallback((id: string) => {
    call("/customers/" + id)
      .then((d) => setDetail(d))
      .catch((e: Error) => setError(e.message));
  }, []);

  function pick(id: string) {
    setSelected(id);
    setDetail(null);
    setMode("view");
    setShowAll(false);
    setError("");
    loadDetail(id);
    if (window.innerWidth < 760) setTimeout(() => paneRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  }

  async function save(v: Values) {
    setBusy(true);
    setFormError("");
    try {
      if (mode === "new") {
        const d = await call("/customers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(v) });
        loadList();
        pick(d.id);
      } else if (selected) {
        await call("/customers/" + selected, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(v) });
        setMode("view");
        loadList();
        loadDetail(selected);
      }
    } catch (e) {
      setFormError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const c = detail?.customer;
  const paid = detail ? detail.payments.reduce((n, p) => n + p.amountKes, 0) : 0;
  const shown = detail ? (showAll ? detail.conversations : detail.conversations.slice(0, 8)) : [];

  return (
    <main className="inbox">
      <section className="inbox-list" aria-label="Customers">
        <div className="cust-tools">
          <label htmlFor="cust-search" className="sr">Search customers</label>
          <input id="cust-search" className="search" type="search" placeholder="Search name, company, phone or email" value={q} onChange={(e) => setQ(e.target.value)} />
          <button className="btn" onClick={() => { setMode("new"); setSelected(null); setDetail(null); setFormError(""); }}>Add customer</button>
        </div>
        {!items && !error && <p className="muted pad">Loading…</p>}
        {items && items.length === 0 && <p className="muted pad">{term ? "No customer matches that search." : "No customers yet. Add the first one."}</p>}
        {items?.map((i) => (
          <button key={i.id} className={"inbox-row" + (selected === i.id ? " sel" : "")} onClick={() => pick(i.id)}>
            <span className="row-top">
              <b>{i.name}</b>
              <span className="muted">{i.lastContactAt ? day(i.lastContactAt) : ""}</span>
            </span>
            <span className="row-last muted">{[i.company, i.phone ?? i.email].filter(Boolean).join(" · ") || "No contact details"}</span>
            <span className="row-mid">
              <span className="chip">{i.conversationCount} {i.conversationCount === 1 ? "conversation" : "conversations"}</span>
              {i.lastChannel && <span className="chip">{CHANNEL_NAMES[i.lastChannel] ?? i.lastChannel}</span>}
            </span>
          </button>
        ))}
        {items && total > items.length && <p className="muted pad">Showing the first {items.length} of {total}. Type in the search box to narrow it down.</p>}
      </section>

      <section className="inbox-thread" aria-label="Customer" ref={paneRef}>
        {error && <p className="problem pad" role="alert">{error}</p>}

        {mode === "new" && (
          <CustomerForm title="Add a customer" initial={{ name: "", company: "", phone: "", email: "" }} busy={busy} error={formError} onSave={save} onCancel={() => setMode("view")} />
        )}

        {mode !== "new" && !selected && <p className="muted pad">Pick a customer on the left, or add a new one.</p>}
        {mode !== "new" && selected && !detail && !error && <p className="muted pad">Loading…</p>}

        {mode === "edit" && c && (
          <CustomerForm title={"Edit " + c.name} initial={{ name: c.name, company: c.company ?? "", phone: c.phone ?? "", email: c.email ?? "" }} busy={busy} error={formError} onSave={save} onCancel={() => setMode("view")} />
        )}

        {mode === "view" && detail && c && (
          <>
            <header className="thread-head">
              <div>
                <h2>{c.name}</h2>
                <p className="muted">{[c.company, c.phone, c.email].filter(Boolean).join(" · ") || "No contact details yet"}</p>
                <p className="muted">Customer since {day(c.createdAt)}</p>
              </div>
              <div className="thread-actions">
                <button className="btn quiet" onClick={() => { setMode("edit"); setFormError(""); }}>Edit details</button>
              </div>
            </header>

            <div className="cust-summary">
              <span><b>{detail.conversations.length}</b> conversations</span>
              <span><b>{detail.payments.length}</b> M-Pesa payments</span>
              <span><b>{kes(paid)}</b> paid in total</span>
            </div>

            {detail.deals.length > 0 && (
              <div className="cust-block">
                <h3>Deals</h3>
                <ul className="plain">
                  {detail.deals.map((d) => (
                    <li key={d.id}><span>{d.title}</span><span className="muted">{STAGES[d.stage] ?? d.stage} · {kes(d.valueKes)}</span></li>
                  ))}
                </ul>
              </div>
            )}

            {detail.payments.length > 0 && (
              <div className="cust-block">
                <h3>M-Pesa payments</h3>
                <ul className="plain">
                  {detail.payments.map((p) => (
                    <li key={p.id}><span>{p.mpesaCode} · {kes(p.amountKes)}</span><span className="muted">{day(p.receivedAt)}</span></li>
                  ))}
                </ul>
              </div>
            )}

            <div className="cust-block">
              <h3>History</h3>
              {detail.conversations.length === 0 && <p className="muted">Nothing yet. Calls, chats and emails from this customer will appear here.</p>}
              <ul className="plain hist-list">
                {shown.map((v) => <History key={v.id} conv={v} />)}
              </ul>
              {!showAll && detail.conversations.length > 8 && (
                <button className="btn quiet" onClick={() => setShowAll(true)}>Show all {detail.conversations.length}</button>
              )}
            </div>
          </>
        )}
      </section>
    </main>
  );
}
`);

{
  const cssPath = full("apps/web/src/styles.css");
  const marker = "/* --- customers screen --- */";
  let css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";
  if (css.includes(marker)) {
    console.log("skipped apps/web/src/styles.css (already updated)");
  } else {
    css += String.raw`

/* --- customers screen --- */
.cust-tools { display: flex; flex-direction: column; gap: 8px; padding: 12px 16px; border-bottom: 1px solid var(--line, #d5dedb); }
.search { width: 100%; padding: 10px 12px; border: 1px solid var(--line, #d5dedb); border-radius: 6px; font: inherit; background: var(--surface, #fff); color: inherit; }
.search:focus { outline: 2px solid var(--teal, #0F6B5C); outline-offset: 1px; }
.cust-tools .btn { width: auto; align-self: flex-start; padding: 8px 16px; }
.cust-summary { display: flex; flex-wrap: wrap; gap: 8px 24px; padding: 12px 16px; border-bottom: 1px solid var(--line, #d5dedb); }
.cust-block { padding: 16px; border-bottom: 1px solid var(--line, #d5dedb); }
.cust-block:last-child { border-bottom: 0; }
.cust-block h3 { margin: 0 0 8px; font-size: 16px; }
.plain { list-style: none; margin: 0; padding: 0; }
.plain li { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 16px; padding: 6px 0; }
.hist-list li { display: block; padding: 0; border-bottom: 1px solid var(--line, #d5dedb); }
.hist-list li:last-child { border-bottom: 0; }
.hist-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; width: 100%; text-align: left; background: transparent; border: 0; padding: 10px 0; font: inherit; color: inherit; cursor: pointer; }
.hist-head:focus-visible { outline: 2px solid var(--teal, #0F6B5C); outline-offset: 2px; }
.hist-title { font-weight: 600; overflow-wrap: anywhere; }
.hist-meta { font-size: 13px; }
.hist-body { display: flex; flex-direction: column; gap: 8px; padding: 0 0 12px; }
.hist-body p { margin: 0; }
.cust-form { display: flex; flex-direction: column; padding: 16px; max-width: 460px; }
.cust-form h2 { margin: 0 0 12px; }
.cust-form label { font-size: 13px; color: var(--muted, #5b6b68); margin-bottom: 4px; }
.cust-form input { padding: 10px 12px; border: 1px solid var(--line, #d5dedb); border-radius: 6px; font: inherit; margin-bottom: 14px; background: var(--surface, #fff); color: inherit; }
.cust-form input:focus { outline: 2px solid var(--teal, #0F6B5C); outline-offset: 1px; }
.cust-form-row { display: flex; gap: 8px; }
.cust-form-row .btn { width: auto; padding: 8px 20px; }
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
  const idx = typeof find === "string" ? s.indexOf(find) : s.search(find);
  if (idx === -1) {
    console.log("!! Could not update " + rel + " automatically. Tell Claude this was not found:\n   " + String(find).slice(0, 80));
    return;
  }
  fs.writeFileSync(p, s.replace(find, () => repl));
  console.log("updated " + rel);
}

swap("apps/api/src/server.ts", 'import { registerAgentRoutes } from "./agents.js";', 'import { registerAgentRoutes } from "./agents.js";\nimport { registerCustomerRoutes } from "./customers.js";', "registerCustomerRoutes");
swap("apps/api/src/server.ts", "await registerAgentRoutes(app);", "await registerAgentRoutes(app);\nawait registerCustomerRoutes(app);", "await registerCustomerRoutes(app)");

swap("apps/web/src/Gate.tsx", 'import Agents from "./Agents";', 'import Agents from "./Agents";\nimport Customers from "./Customers";', "import Customers");
swap(
  "apps/web/src/Gate.tsx",
  /function Body\(\{ role \}: \{ role: Role \}\) \{[\s\S]*?\r?\n\}\r?\n/,
  [
    'type Tab = "dash" | "inbox" | "customers" | "agents";',
    "",
    "function Body({ role }: { role: Role }) {",
    '  const isAgent = role === "AGENT";',
    '  const [tab, setTab] = useState<Tab>(isAgent ? "inbox" : "dash");',
    "  const tabs: { key: Tab; label: string }[] = isAgent",
    '    ? [{ key: "inbox", label: "Inbox" }, { key: "customers", label: "Customers" }]',
    '    : [{ key: "dash", label: "Dashboard" }, { key: "inbox", label: "Inbox" }, { key: "customers", label: "Customers" }, { key: "agents", label: "Agents" }];',
    "  return (",
    "    <>",
    '      <div className="tabs">',
    "        {tabs.map((t) => (",
    '          <button key={t.key} className={tab === t.key ? "on" : ""} onClick={() => setTab(t.key)}>{t.label}</button>',
    "        ))}",
    "      </div>",
    '      {tab === "dash" ? <App /> : tab === "inbox" ? <Inbox /> : tab === "customers" ? <Customers /> : <Agents />}',
    "    </>",
    "  );",
    "}",
    "",
  ].join("\n"),
  "<Customers />"
);

console.log(`
Done. The API restarts by itself and the web app reloads by itself.
If a window has stopped, start it again (see start-sikia.cmd).

Then sign in and open the new Customers tab:
  - Type in the search box to find a customer.
  - Click a customer to see their deals, M-Pesa payments and full history.
  - Click Add customer, or Edit details, to change the list.
Agents see Inbox and Customers. Supervisors and admins see all four tabs.
`);
