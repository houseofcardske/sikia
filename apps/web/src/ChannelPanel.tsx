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
