import { useEffect, useState } from "react";

type Row = { channel: string; state: "GREEN" | "AMBER" | "RED"; reason?: string };
const colour = { GREEN: "#1B7F4B", AMBER: "#B07A10", RED: "#B3342B" };

export default function App() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch("/api/channels/health")
      .then((r) => r.json())
      .then((d) => setRows(d.channels))
      .catch(() => setError("Cannot reach the Sikia API. Is it running?"));
  }, []);

  return (
    <main style={{ fontFamily: "system-ui", maxWidth: 560, margin: "40px auto", padding: "0 16px", color: "#10201C" }}>
      <h1 style={{ color: "#0F6B5C" }}>Sikia</h1>
      <h2>Channel health</h2>
      {error && <p>{error}</p>}
      {!rows && !error && <p>Loading…</p>}
      {rows?.map((r) => (
        <p key={r.channel}>
          <b style={{ color: colour[r.state] }}>● {r.state}</b> {r.channel}
          {r.reason ? ` · ${r.reason}` : ""}
        </p>
      ))}
    </main>
  );
}
