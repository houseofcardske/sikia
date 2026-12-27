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
  canDelete?: boolean;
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
  if (!r.ok) throw Object.assign(new Error(d.error ?? "Something went wrong. Please try again."), { existingId: d.existingId as string | undefined });
  return d;
}

function CustomerForm(props: { initial: Values; title: string; busy: boolean; error: string; existingId?: string; onOpenExisting?: (id: string) => void; onSave: (v: Values) => void; onCancel: () => void }) {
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
      {props.existingId && props.onOpenExisting && (
        <p><button type="button" className="btn quiet" onClick={() => props.onOpenExisting!(props.existingId!)}>Open the existing customer</button></p>
      )}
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
  const [existingId, setExistingId] = useState<string | undefined>(undefined);
  const [confirmDelete, setConfirmDelete] = useState(false);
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
    setExistingId(undefined);
    setConfirmDelete(false);
    loadDetail(id);
    if (window.innerWidth < 760) setTimeout(() => paneRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  }

  async function save(v: Values) {
    setBusy(true);
    setFormError("");
    setExistingId(undefined);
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
      setExistingId((e as Error & { existingId?: string }).existingId);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!selected) return;
    setBusy(true);
    try {
      await call("/customers/" + selected, { method: "DELETE" });
      setSelected(null);
      setDetail(null);
      setConfirmDelete(false);
      setError("");
      loadList();
    } catch (e) {
      setError((e as Error).message);
      setConfirmDelete(false);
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
          <CustomerForm title="Add a customer" initial={{ name: "", company: "", phone: "", email: "" }} busy={busy} error={formError} existingId={existingId} onOpenExisting={pick} onSave={save} onCancel={() => setMode("view")} />
        )}

        {mode !== "new" && !selected && <p className="muted pad">Pick a customer on the left, or add a new one.</p>}
        {mode !== "new" && selected && !detail && !error && <p className="muted pad">Loading…</p>}

        {mode === "edit" && c && (
          <CustomerForm title={"Edit " + c.name} initial={{ name: c.name, company: c.company ?? "", phone: c.phone ?? "", email: c.email ?? "" }} busy={busy} error={formError} existingId={existingId} onOpenExisting={pick} onSave={save} onCancel={() => setMode("view")} />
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
                <button className="btn quiet" onClick={() => { setMode("edit"); setFormError(""); setExistingId(undefined); }}>Edit details</button>
                {detail.canDelete && !confirmDelete && <button className="btn quiet danger" onClick={() => setConfirmDelete(true)}>Delete</button>}
                {detail.canDelete && confirmDelete && (
                  <span className="confirm-del" role="alert">
                    Delete {c.name}?
                    <button className="btn danger-solid" disabled={busy} onClick={remove}>Yes, delete</button>
                    <button className="btn quiet" onClick={() => setConfirmDelete(false)}>Keep</button>
                  </span>
                )}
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
