import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { apiFetch, ApiError } from "../lib/api.js";

interface Consent {
  agency: string;
  candidateName: string | null;
  vacancy: { roleTemplate: string; facility: string; organisation: string; startAt: string; endAt: string } | null;
  proposalStatus: string;
  consent: { status: "PENDING" | "CONFIRMED" | "DECLINED"; respondedAt: string | null };
}

// Public route: the emailed link is the credential. The person an agency
// has put forward confirms it was with their agreement, or declines and
// the proposal is withdrawn.
export default function ProposalConsent() {
  const { token } = useParams<{ token: string }>();
  const [data, setData] = useState<Consent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) return;
    apiFetch<Consent>(`/v1/commercial/consent/${token}`)
      .then(setData)
      .catch((err) => setError(err instanceof ApiError && err.status === 404 ? "This link isn't valid." : "Could not load this proposal."));
  }, [token]);

  async function decide(decision: "CONFIRM" | "DECLINE") {
    if (!token) return;
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/v1/commercial/consent/${token}`, { method: "POST", body: JSON.stringify({ decision }) });
      setData(await apiFetch<Consent>(`/v1/commercial/consent/${token}`));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not record your answer.");
    } finally {
      setBusy(false);
    }
  }

  if (error && !data) return <p style={{ color: "#a33", maxWidth: 440, margin: "48px auto" }}>{error}</p>;
  if (!data) return <p>Loading…</p>;

  return (
    <section style={{ maxWidth: 480, margin: "48px auto" }}>
      <h2>An agency has put you forward</h2>
      <p style={{ fontSize: 14 }}>
        <strong>{data.agency}</strong> has proposed {data.candidateName ?? "you"} for:
      </p>
      {data.vacancy && (
        <ul style={{ fontSize: 14 }}>
          <li>
            {data.vacancy.roleTemplate} at {data.vacancy.facility} ({data.vacancy.organisation})
          </li>
          <li>
            {new Date(data.vacancy.startAt).toLocaleString()} – {new Date(data.vacancy.endAt).toLocaleString()}
          </li>
        </ul>
      )}
      {data.consent.status === "PENDING" ? (
        <>
          <p style={{ fontSize: 13, color: "#555" }}>
            If you agreed to this, confirm it. If you did not, decline and the proposal is withdrawn. Nothing else happens
            until the health service assesses and selects a candidate.
          </p>
          <div style={{ display: "flex", gap: 12 }}>
            <button type="button" disabled={busy} onClick={() => void decide("CONFIRM")} style={{ padding: 10 }}>
              Yes, I agreed to this
            </button>
            <button type="button" disabled={busy} onClick={() => void decide("DECLINE")} style={{ padding: 10 }}>
              No — withdraw it
            </button>
          </div>
        </>
      ) : (
        <p style={{ fontSize: 14 }}>
          {data.consent.status === "CONFIRMED" ? "Thank you — you confirmed this proposal" : "You declined — the proposal has been withdrawn"}
          {data.consent.respondedAt && ` on ${new Date(data.consent.respondedAt).toLocaleString()}`}.
        </p>
      )}
      {error && <p style={{ color: "#a33", fontSize: 13 }}>{error}</p>}
    </section>
  );
}
