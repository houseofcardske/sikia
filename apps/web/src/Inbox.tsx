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
  subject: string | null;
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
                {thread.subject && <p><b>{thread.subject}</b></p>}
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
