import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { apiFetch } from "../lib/api.js";

// Public route (no session). The API answers 202 whether or not the
// address is known, and the page says the same thing either way — this
// form must never confirm that an account exists.
export default function ForgotPassword() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await apiFetch("/v1/auth/password-reset/request", { method: "POST", body: JSON.stringify({ email }) });
      setSent(true);
    } catch {
      setError("Could not send the request. Try again in a minute.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section style={{ maxWidth: 360, margin: "48px auto" }}>
      <h2>Reset your password</h2>
      {sent ? (
        <p style={{ fontSize: 14 }}>
          If an account exists for <strong>{email}</strong>, a reset link is on its way. It expires in one hour.
        </p>
      ) : (
        <form onSubmit={onSubmit} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <label>
            Email
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoFocus
              style={{ display: "block", width: "100%", padding: 8, marginTop: 4 }}
            />
          </label>
          {error && <p style={{ color: "#a33", fontSize: 13 }}>{error}</p>}
          <button type="submit" disabled={submitting} style={{ padding: 10 }}>
            {submitting ? "Sending…" : "Send reset link"}
          </button>
        </form>
      )}
      <p style={{ marginTop: 16, fontSize: 13 }}>
        <Link to="/">&larr; Back to sign in</Link>
      </p>
    </section>
  );
}
