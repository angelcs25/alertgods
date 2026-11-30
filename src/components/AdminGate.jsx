import { useEffect, useState } from "react";
import { adminLogin, checkAdminSession, clearAdminToken } from "../services/adminAuth";

// The password is checked by the scanner server, never in this file.
// See src/services/adminAuth.js and scanner/admin_auth.js.

export function adminLogout() {
  clearAdminToken();
  window.location.hash = "/";
  window.location.reload();
}

export default function AdminGate({ children }) {
  const [authed, setAuthed] = useState(false);
  const [checking, setChecking] = useState(true);
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const [shake, setShake] = useState(false);

  // On load, reuse a saved session if the server still accepts it.
  useEffect(() => {
    let cancelled = false;
    checkAdminSession().then(ok => {
      if (!cancelled) { setAuthed(ok); setChecking(false); }
    });
    return () => { cancelled = true; };
  }, []);

  async function attempt() {
    if (busy || !input.trim()) return;
    setBusy(true);
    try {
      await adminLogin(input.trim());
      setAuthed(true);
    } catch (e) {
      setError(e.message || "Incorrect password");
      setShake(true);
      setInput("");
      setTimeout(() => setShake(false), 500);
    } finally {
      setBusy(false);
    }
  }

  if (authed) return <>{children}</>;
  if (checking) return <div style={{ minHeight: "100vh", background: "#050c18" }} />;

  const mono = "'JetBrains Mono','Fira Code',monospace";

  return (
    <div style={{ minHeight: "100vh", background: "#050c18", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: mono }}>
      <style>{`
        @keyframes shake { 0%,100%{transform:translateX(0)} 20%,60%{transform:translateX(-6px)} 40%,80%{transform:translateX(6px)} }
        .gi { background:#0d1117; border:1px solid #1a2530; color:#c8d0d8; font-family:${mono}; font-size:13px; padding:11px 14px; border-radius:2px; width:100%; outline:none; letter-spacing:.1em; transition:border-color .15s; }
        .gi:focus { border-color:#2a4060; }
      `}</style>

      <div style={{ width: 340, animation: shake ? "shake 0.5s ease" : "none" }}>
        <div style={{ textAlign: "center", marginBottom: 36 }}>
          <div style={{ fontSize: 18, color: "#00c97a", fontWeight: 600, letterSpacing: "0.15em", marginBottom: 6 }}>◈ALERTGODS</div>
          <div style={{ fontSize: 10, color: "#2a4060", letterSpacing: "0.2em" }}>ADMIN ACCESS</div>
        </div>
        <div style={{ background: "#080f1c", border: "1px solid #0f1e30", borderRadius: 4, padding: "28px 24px" }}>
          <div style={{ fontSize: 9, color: "#2a3a4a", letterSpacing: "0.15em", marginBottom: 16 }}>ENTER PASSWORD</div>
          <input
            className="gi"
            type="password"
            placeholder="••••••••••••"
            value={input}
            onChange={e => { setInput(e.target.value); setError(""); }}
            onKeyDown={e => e.key === "Enter" && attempt()}
            autoFocus
          />
          {error && (
            <div style={{ fontSize: 10, color: "#e05050", marginTop: 8 }}>✗ {error}</div>
          )}
          <button
            onClick={attempt}
            disabled={busy}
            style={{ width: "100%", marginTop: 16, background: "#00c97a", color: "#030f08", border: "none", padding: 11, borderRadius: 2, fontFamily: mono, fontSize: 11, fontWeight: 600, letterSpacing: "0.1em", cursor: busy ? "wait" : "pointer", opacity: busy ? 0.7 : 1 }}
          >
            {busy ? "CHECKING…" : "ENTER →"}
          </button>
        </div>
        <div style={{ textAlign: "center", marginTop: 20 }}>
          <button
            onClick={() => { window.location.hash = "/"; }}
            style={{ background: "none", border: "none", color: "#2a4060", fontFamily: mono, fontSize: 10, cursor: "pointer" }}
          >
            ← Back to site
          </button>
        </div>
      </div>
    </div>
  );
}