import { useEffect, useState } from "react";

type Row = {
  id: string;
  name: string;
  callsAnswered: number;
  avgHandleSecs: number | null;
  conversationsResolved: number;
  messagesSent: number;
  avgFirstReplySecs: number | null;
};

type Team = Omit<Row, "id" | "name">;
type Payload = { range: string; from: string; agents: Row[]; team: Team };

const RANGES: { key: string; label: string }[] = [
  { key: "today", label: "Today" },
  { key: "7d", label: "Last 7 days" },
  { key: "30d", label: "Last 30 days" },
];

const secs = (s: number | null) => {
  if (s === null) return "–";
  const m = Math.floor(s / 60);
  return m > 0 ? m + "m " + (s % 60) + "s" : s + "s";
};

export default function Agents() {
  const [range, setRange] = useState("today");
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let stop = false;
    const load = () =>
      fetch("/api/agents/performance?range=" + range)
        .then((r) => {
          if (!r.ok) throw new Error(String(r.status));
          return r.json();
        })
        .then((d: Payload) => {
          if (!stop) {
            setData(d);
            setError("");
          }
        })
        .catch(() => {
          if (!stop) setError("Cannot load agent figures right now.");
        });
    setData(null);
    load();
    const t = setInterval(load, 30000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [range]);

  const maxCalls = data ? Math.max(1, ...data.agents.map((a) => a.callsAnswered)) : 1;

  return (
    <main className="page">
      <header className="top">
        <h1>Agents</h1>
        <span className="sub">Worked out automatically from calls and messages</span>
      </header>

      <div className="range" role="group" aria-label="Time period">
        {RANGES.map((r) => (
          <button key={r.key} className={range === r.key ? "on" : ""} onClick={() => setRange(r.key)}>
            {r.label}
          </button>
        ))}
      </div>

      {error && <p className="problem">{error}</p>}
      {!data && !error && <p className="muted">Loading…</p>}

      {data && (
        <>
          <div className="tiles">
            <div className="tile"><div className="tile-name">Calls answered</div><div className="tile-value">{data.team.callsAnswered}</div><div className="tile-note">All agents</div></div>
            <div className="tile"><div className="tile-name">Average handle time</div><div className="tile-value">{secs(data.team.avgHandleSecs)}</div><div className="tile-note">Talk, hold and wrap-up</div></div>
            <div className="tile"><div className="tile-name">Conversations resolved</div><div className="tile-value">{data.team.conversationsResolved}</div><div className="tile-note">Calls and chats</div></div>
            <div className="tile"><div className="tile-name">Average first reply</div><div className="tile-value">{secs(data.team.avgFirstReplySecs)}</div><div className="tile-note">WhatsApp and email</div></div>
          </div>

          {data.agents.length === 0 && <p className="muted">There are no agents yet.</p>}

          {data.agents.length > 0 && (
            <div className="table-wrap">
              <table className="agents-table">
                <thead>
                  <tr>
                    <th scope="col">Agent</th>
                    <th scope="col">Calls answered</th>
                    <th scope="col">Handle time</th>
                    <th scope="col">Resolved</th>
                    <th scope="col">Messages sent</th>
                    <th scope="col">First reply</th>
                  </tr>
                </thead>
                <tbody>
                  {data.agents.map((a) => (
                    <tr key={a.id}>
                      <th scope="row">{a.name}</th>
                      <td>
                        <span className="bar-cell">
                          <span className="bar" style={{ width: Math.round((a.callsAnswered / maxCalls) * 100) + "%" }} />
                          <span className="bar-num">{a.callsAnswered}</span>
                        </span>
                      </td>
                      <td>{secs(a.avgHandleSecs)}</td>
                      <td>{a.conversationsResolved}</td>
                      <td>{a.messagesSent}</td>
                      <td>{secs(a.avgFirstReplySecs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <p className="muted foot">
            Handle time is talk, hold and wrap-up added together. First reply is the time from the customer's first
            message to the agent's first answer. A dash means there was nothing to measure in this period.
          </p>
        </>
      )}
    </main>
  );
}
