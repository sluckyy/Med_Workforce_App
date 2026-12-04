import { useEffect, useState, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { apiFetch, ApiError, setSession } from "../lib/api.js";
import { useAuth } from "../lib/auth-context.js";

interface Invite {
  email: string;
  displayName: string | null;
  organisations: Array<{ name: string; role: string }>;
  expiresAt: string;
}

interface Session {
  accessToken: string;
  refreshToken: string;
}

// Public route: a newly provisioned staff member lands here from the
// invite email (or a link the administrator relayed) and chooses their
// own password — nobody else ever knows it.
export default function AcceptInvite() {
  const { token } = useParams<{ token: string }>();
  const navigate = useNavigate();
  const { refreshUser } = useAuth();
  const [invite, setInvite] = useState<Invite | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!token) return;
    apiFetch<Invite>(`/v1/auth/invite/${token}`)
      .then(setInvite)
      .catch((err) =>
        setLoadError(
          err instanceof ApiError && err.status === 404
            ? "This invite link is invalid, has already been used, or has expired. Ask your administrator for a new one."
            : "Could not load this invite.",
        ),
      );
  }, [token]);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (password !== confirm) {
      setError("The two passwords don't match.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const session = await apiFetch<Session>("/v1/auth/invite/accept", {
        method: "POST",
        body: JSON.stringify({ token, password }),
      });
      setSession(session.accessToken, session.refreshToken);
      await refreshUser();
      navigate("/");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not accept the invite.");
    } finally {
      setSubmitting(false);
    }
  }

  if (loadError) return <p style={{ color: "#a33", maxWidth: 420, margin: "48px auto" }}>{loadError}</p>;
  if (!invite) return <p>Loading…</p>;

  return (
    <section style={{ maxWidth: 400, margin: "48px auto" }}>
      <h2>Welcome{invite.displayName ? `, ${invite.displayName}` : ""}</h2>
      <p style={{ fontSize: 14 }}>
        You have been given access as <strong>{invite.email}</strong>:
      </p>
      <ul style={{ fontSize: 14 }}>
        {invite.organisations.map((o, i) => (
          <li key={i}>
            {o.role.replaceAll("_", " ").toLowerCase()} at {o.name}
          </li>
        ))}
      </ul>
      <form onSubmit={onSubmit} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <label>
          Choose a password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={12}
            autoFocus
            style={{ display: "block", width: "100%", padding: 8, marginTop: 4 }}
          />
          <span style={{ fontSize: 12, color: "#666" }}>At least 12 characters.</span>
        </label>
        <label>
          Confirm password
          <input
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            required
            minLength={12}
            style={{ display: "block", width: "100%", padding: 8, marginTop: 4 }}
          />
        </label>
        {error && <p style={{ color: "#a33", fontSize: 13 }}>{error}</p>}
        <button type="submit" disabled={submitting} style={{ padding: 10 }}>
          {submitting ? "Setting up…" : "Set password and sign in"}
        </button>
      </form>
      <p style={{ fontSize: 12, color: "#666", marginTop: 16 }}>
        This link expires {new Date(invite.expiresAt).toLocaleString()}.
      </p>
    </section>
  );
}
