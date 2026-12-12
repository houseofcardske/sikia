import { useCallback, useEffect, useState } from "react";
import App from "./App";
import Login from "./Login";

type Role = "AGENT" | "SUPERVISOR" | "ADMIN";
type Me = { name: string; role: Role; tenantName: string };

const ROLE_NAMES: Record<Role, string> = {
  AGENT: "Agent",
  SUPERVISOR: "Supervisor",
  ADMIN: "Admin",
};

function AgentHome() {
  return (
    <main className="page">
      <h2>Your inbox</h2>
      <p className="muted">
        The agent inbox is the next screen to be built. Supervisors and admins see the dashboard.
      </p>
    </main>
  );
}

export default function Gate() {
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<"loading" | "out" | "in" | "error">("loading");

  const check = useCallback(() => {
    fetch("/api/auth/me")
      .then(async (r) => {
        if (r.ok) {
          const d = await r.json();
          setMe(d.user);
          setState("in");
        } else {
          setState("out");
        }
      })
      .catch(() => setState("error"));
  }, []);

  useEffect(() => {
    check();
  }, [check]);

  const signOut = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      // Signing out locally is still the right thing to do.
    }
    setMe(null);
    setState("out");
  };

  if (state === "loading") {
    return (
      <main className="page">
        <p className="muted">Loading…</p>
      </main>
    );
  }

  if (state === "error") {
    return (
      <main className="page">
        <p className="problem">Cannot reach the Sikia server.</p>
        <button className="btn quiet" onClick={check}>Try again</button>
      </main>
    );
  }

  if (state === "out" || !me) return <Login onDone={check} />;

  return (
    <>
      <div className="userbar">
        <span>{me.name} · {ROLE_NAMES[me.role]}</span>
        <button className="btn quiet" onClick={signOut}>Sign out</button>
      </div>
      {me.role === "AGENT" ? <AgentHome /> : <App />}
    </>
  );
}
