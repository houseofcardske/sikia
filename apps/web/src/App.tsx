import { useEffect, useState } from "react";

type Kpis = {
  callsOffered: number;
  callsAnswered: number;
  serviceLevelPct: number;
  serviceLevelTargetSecs: number;
  serviceLevelTargetPct: number;
  abandonRatePct: number;
  avgSpeedOfAnswerSecs: number;
  avgHandleTimeSecs: number;
};

type Channel = {
  channel: string;
  state: "GREEN" | "AMBER" | "RED";
  reason?: string;
  checkedAt: string;
};

type Conversation = {
  id: string;
  channel: string;
  status: string;
  queue: string | null;
  disposition: string | null;
  openedAt: string;
  contact: { name: string; company: string | null };
  lastMessage: { direction: string; body: string; createdAt: string } | null;
};

const fmtSecs = (s: number) => {
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  return m > 0 ? `${m}m ${r}s` : `${r}s`;
};

const fmtTime = (iso: string) =>
  new Date(iso).toLocaleString("en-KE", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

const label = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();
const CHANNEL_NAMES: Record<string, string> = {
  VOICE: "Voice",
  WHATSAPP: "WhatsApp",
  MESSENGER: "Messenger",
  INSTAGRAM: "Instagram",
  EMAIL: "Email",
  SMS: "SMS",
};
const channelName = (c: string) => CHANNEL_NAMES[c] ?? label(c);
function useApi<T>(path: string, everyMs = 15000) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let stop = false;
    const load = () =>
      fetch(`/api${path}`)
        .then((r) => {
          if (!r.ok) throw new Error(String(r.status));
          return r.json();
        })
        .then((d) => {
          if (!stop) {
            setData(d);
            setError("");
          }
        })
        .catch(() => {
          if (!stop) setError("Cannot load this right now.");
        });
    load();
    const timer = setInterval(load, everyMs);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [path, everyMs]);

  return { data, error };
}

function Tile(props: { name: string; value: string; note: string; tone?: "good" | "warn" }) {
  return (
    <div className={`tile ${props.tone ?? ""}`}>
      <div className="tile-name">{props.name}</div>
      <div className="tile-value">{props.value}</div>
      <div className="tile-note">{props.note}</div>
    </div>
  );
}

export default function App() {
  const kpis = useApi<Kpis>("/kpis");
  const channels = useApi<{ channels: Channel[] }>("/channels/health");
  const convs = useApi<{ conversations: Conversation[] }>("/conversations");

  const k = kpis.data;

  return (
    <main className="page">
      <header className="top">
        <h1>Sikia</h1>
        <span className="sub">Supervisor dashboard · Demo Call Center</span>
      </header>

      <section aria-label="Key figures">
        <h2>Today at a glance</h2>
        {kpis.error && <p className="problem">{kpis.error}</p>}
        {!k && !kpis.error && <p className="muted">Loading…</p>}
        {k && (
          <div className="tiles">
            <Tile
              name="Service level"
              value={`${k.serviceLevelPct}%`}
              note={`Answered within ${k.serviceLevelTargetSecs}s. Target ${k.serviceLevelTargetPct}%.`}
              tone={k.serviceLevelPct >= k.serviceLevelTargetPct ? "good" : "warn"}
            />
            <Tile
              name="Abandon rate"
              value={`${k.abandonRatePct}%`}
              note={`${k.callsOffered - k.callsAnswered} of ${k.callsOffered} calls not answered`}
            />
            <Tile
              name="Average speed of answer"
              value={fmtSecs(k.avgSpeedOfAnswerSecs)}
              note="How long callers wait"
            />
            <Tile
              name="Average handle time"
              value={fmtSecs(k.avgHandleTimeSecs)}
              note="Talk, hold and wrap-up"
            />
          </div>
        )}
      </section>

      <div className="columns">
        <section aria-label="Channel health">
          <h2>Channel health</h2>
          {channels.error && <p className="problem">{channels.error}</p>}
          {!channels.data && !channels.error && <p className="muted">Loading…</p>}
          <ul className="channels">
            {channels.data?.channels.map((c) => (
              <li key={c.channel}>
                <span className={`dot ${c.state.toLowerCase()}`} aria-hidden="true" />
                <span className="ch-name">{channelName(c.channel)}</span>
                <span className="ch-state">
                  {c.state === "GREEN" ? "Working" : c.state === "AMBER" ? "Needs attention" : "Down"}
                </span>
                {c.reason && <span className="ch-reason">{c.reason}</span>}
              </li>
            ))}
          </ul>
        </section>

        <section aria-label="Conversations">
          <h2>Conversations</h2>
          {convs.error && <p className="problem">{convs.error}</p>}
          {!convs.data && !convs.error && <p className="muted">Loading…</p>}
          {convs.data && convs.data.conversations.length === 0 && (
            <p className="muted">No conversations yet.</p>
          )}
          <ul className="convs">
            {convs.data?.conversations.map((c) => (
              <li key={c.id}>
                <div className="conv-head">
                  <b>{c.contact.name}</b>
                  {c.contact.company && <span className="muted"> · {c.contact.company}</span>}
                </div>
                <div className="conv-meta">
                  <span className="badge">{channelName(c.channel)}</span>
                  <span className="badge status">{label(c.status)}</span>
                  {c.queue && <span className="muted">{c.queue}</span>}
                  <span className="muted">{fmtTime(c.lastMessage?.createdAt ?? c.openedAt)}</span>
                </div>
                {c.lastMessage && (
                  <div className="conv-body">
                    {c.lastMessage.direction === "OUTBOUND" ? "You: " : ""}
                    {c.lastMessage.body}
                  </div>
                )}
                {!c.lastMessage && c.disposition && (
                  <div className="conv-body">Outcome: {c.disposition}</div>
                )}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </main>
  );
}