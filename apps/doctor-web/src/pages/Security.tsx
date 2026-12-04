import { useCallback, useEffect, useState, type FormEvent } from "react";
import { apiFetch, ApiError, setSession } from "../lib/api.js";
import { useAuth } from "../lib/auth-context.js";

interface EnrollResponse {
  secret: string;
  qrCodeDataUrl: string;
}

interface ConfirmResponse {
  backupCodes: string[];
}

type Stage = "idle" | "enrolling" | "confirming" | "showingBackupCodes";

export default function Security() {
  const { user, refreshUser } = useAuth();
  const [stage, setStage] = useState<Stage>("idle");
  const [enrollment, setEnrollment] = useState<EnrollResponse | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState("");
  const [disableCode, setDisableCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    void refreshUser();
    // Only needed once, on mount, to pick up the latest mfaEnabled status —
    // refreshUser is stable across renders (useCallback in auth-context).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startEnroll = useCallback(async () => {
    setError(null);
    setSubmitting(true);
    try {
      const result = await apiFetch<EnrollResponse>("/v1/auth/mfa/enroll", { method: "POST" });
      setEnrollment(result);
      setStage("enrolling");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not start MFA enrollment.");
    } finally {
      setSubmitting(false);
    }
  }, []);

  async function onConfirm(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const result = await apiFetch<ConfirmResponse>("/v1/auth/mfa/confirm", {
        method: "POST",
        body: JSON.stringify({ code }),
      });
      setBackupCodes(result.backupCodes);
      setStage("showingBackupCodes");
      setCode("");
      await refreshUser();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Invalid code. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  async function onDisable(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await apiFetch("/v1/auth/mfa/disable", {
        method: "POST",
        body: JSON.stringify({ code: disableCode }),
      });
      setDisableCode("");
      await refreshUser();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Invalid code. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  function finishEnrollment() {
    setStage("idle");
    setEnrollment(null);
    setBackupCodes(null);
  }

  if (stage === "showingBackupCodes" && backupCodes) {
    return (
      <section style={{ maxWidth: 480 }}>
        <h2>Two-factor authentication enabled</h2>
        <p style={{ fontSize: 13, color: "#666" }}>
          Save these one-time backup codes somewhere safe. Each can be used once if you lose
          access to your authenticator app. They will not be shown again.
        </p>
        <pre
          style={{
            background: "#f4f4f4",
            padding: 12,
            borderRadius: 4,
            fontSize: 14,
            lineHeight: 1.8,
          }}
        >
          {backupCodes.join("\n")}
        </pre>
        <button type="button" onClick={finishEnrollment} style={{ padding: 10 }}>
          Done
        </button>
      </section>
    );
  }

  if (stage === "enrolling" && enrollment) {
    return (
      <section style={{ maxWidth: 480 }}>
        <h2>Set up two-factor authentication</h2>
        <p style={{ fontSize: 13, color: "#666" }}>
          Scan this QR code with an authenticator app (e.g. Google Authenticator, Authy), or enter
          the secret manually, then enter the 6-digit code it shows.
        </p>
        <img src={enrollment.qrCodeDataUrl} alt="MFA enrollment QR code" style={{ display: "block", margin: "12px 0" }} />
        <p style={{ fontSize: 12, fontFamily: "monospace", wordBreak: "break-all" }}>{enrollment.secret}</p>
        <form onSubmit={onConfirm} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
            autoFocus
            placeholder="123456"
            style={{ padding: 8 }}
          />
          {error && <p style={{ color: "#a33", fontSize: 13 }}>{error}</p>}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" disabled={submitting} style={{ padding: 10 }}>
              {submitting ? "Confirming…" : "Confirm"}
            </button>
            <button
              type="button"
              onClick={() => {
                setStage("idle");
                setEnrollment(null);
                setError(null);
              }}
              style={{ padding: 10 }}
            >
              Cancel
            </button>
          </div>
        </form>
      </section>
    );
  }

  return (
    <section style={{ maxWidth: 480 }}>
      <h2>Security</h2>
      <p style={{ fontSize: 13, color: "#666" }}>
        Two-factor authentication: <strong>{user?.mfaEnabled ? "Enabled" : "Not enabled"}</strong>
      </p>
      {error && <p style={{ color: "#a33", fontSize: 13 }}>{error}</p>}
      {!user?.mfaEnabled ? (
        <button type="button" disabled={submitting} onClick={() => void startEnroll()} style={{ padding: 10 }}>
          {submitting ? "Starting…" : "Enable two-factor authentication"}
        </button>
      ) : (
        <form onSubmit={onDisable} style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 280 }}>
          <label>
            Enter a current code to disable two-factor authentication
            <input
              value={disableCode}
              onChange={(e) => setDisableCode(e.target.value)}
              required
              placeholder="123456 or XXXXX-XXXXX"
              style={{ display: "block", width: "100%", padding: 8, marginTop: 4 }}
            />
          </label>
          <button type="submit" disabled={submitting} style={{ padding: 10 }}>
            {submitting ? "Disabling…" : "Disable two-factor authentication"}
          </button>
        </form>
      )}
      <AccountSection />
    </section>
  );
}

// Password change (step-up: current password required) and "sign out
// everywhere". Both are server-side controls — see modules/identity — so
// the page only has to call them and keep its own tokens in step.
function AccountSection() {
  const { logout } = useAuth();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onChangePassword(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const session = await apiFetch<{ accessToken: string; refreshToken: string }>("/v1/auth/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      // The server revoked every other session and issued this tab a fresh
      // pair; adopt it so this tab is the one that stays signed in.
      setSession(session.accessToken, session.refreshToken);
      setCurrentPassword("");
      setNewPassword("");
      setMessage("Password changed. Every other device has been signed out.");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not change the password.");
    } finally {
      setBusy(false);
    }
  }

  async function signOutEverywhere() {
    if (!window.confirm("Sign out of every device, including this one?")) return;
    setBusy(true);
    try {
      await apiFetch("/v1/auth/logout-all", { method: "POST" });
    } catch {
      // Best effort — the local session is cleared regardless.
    }
    await logout();
  }

  return (
    <>
      <h3 style={{ fontSize: 15, marginTop: 32 }}>Password</h3>
      <form onSubmit={onChangePassword} style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 280 }}>
        <label>
          Current password
          <input
            type="password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            required
            autoComplete="current-password"
            style={{ display: "block", width: "100%", padding: 8, marginTop: 4 }}
          />
        </label>
        <label>
          New password
          <input
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            required
            minLength={12}
            autoComplete="new-password"
            style={{ display: "block", width: "100%", padding: 8, marginTop: 4 }}
          />
          <span style={{ fontSize: 12, color: "#666" }}>At least 12 characters.</span>
        </label>
        {message && <p style={{ color: "#2a6", fontSize: 13, margin: 0 }}>{message}</p>}
        {error && <p style={{ color: "#a33", fontSize: 13, margin: 0 }}>{error}</p>}
        <button type="submit" disabled={busy} style={{ padding: 10 }}>
          {busy ? "Saving…" : "Change password"}
        </button>
      </form>

      <h3 style={{ fontSize: 15, marginTop: 32 }}>Sessions</h3>
      <p style={{ fontSize: 13, color: "#666" }}>
        Left yourself signed in somewhere else? This ends every session on every device, including this one.
      </p>
      <button type="button" disabled={busy} onClick={() => void signOutEverywhere()} style={{ padding: 10 }}>
        Sign out everywhere
      </button>
    </>
  );
}
