import { useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { apiFetch, ApiError } from "../lib/api.js";

// Public route: the URL token is the only credential. On success nothing
// is signed in — the user goes back through the normal sign-in (and MFA,
// if enrolled), so a reset link can never skip the second factor.
export default function ResetPassword() {
  const { token } = useParams<{ token: string }>();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (password !== confirm) {
      setError("The two passwords don't match.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await apiFetch("/v1/auth/password-reset/confirm", {
        method: "POST",
        body: JSON.stringify({ token, newPassword: password }),
      });
      setDone(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not reset the password.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section style={{ maxWidth: 360, margin: "48px auto" }}>
      <h2>Choose a new password</h2>
      {done ? (
        <p style={{ fontSize: 14 }}>
          Your password has been changed and every existing session signed out. <Link to="/">Sign in</Link> with the new
          password.
        </p>
      ) : (
        <form onSubmit={onSubmit} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <label>
            New password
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
            Confirm new password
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
            {submitting ? "Saving…" : "Set new password"}
          </button>
        </form>
      )}
    </section>
  );
}
