import { useCallback, useEffect, useState, type FormEvent } from "react";
import { apiFetch, ApiError } from "../lib/api.js";

interface AgencyVacancy {
  id: string;
  status: string;
  startAt: string;
  endAt: string;
  deliveryMode: string;
  category: string | null;
  sourcing: { stage: string; nextStageAt: string | null };
  organisation: { id: string; name: string };
  facility: { id: string; name: string };
  roleTemplate: { id: string; code: string; name: string };
}

interface AgencyProposal {
  id: string;
  status: string;
  submittedAt: string;
  representedIdentity: { email: string; displayName: string | null } | null;
  rateFeeSnapshot: { feeModel: string; category?: string | null; terms: Record<string, unknown> } | null;
  // Null until a represented (not yet registered) candidate signs up.
  candidateStatus: string | null;
  registered: boolean;
  consent: { status: "PENDING" | "CONFIRMED" | "DECLINED"; respondedAt: string | null };
  vacancy: { id: string; status: string; startAt: string; endAt: string; facility: string; roleTemplate: string } | null;
}

export default function AgencyPortal() {
  const [vacancies, setVacancies] = useState<AgencyVacancy[]>([]);
  const [proposals, setProposals] = useState<AgencyProposal[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const [vacancyList, proposalList] = await Promise.all([
        apiFetch<AgencyVacancy[]>("/v1/commercial/agency/vacancies"),
        apiFetch<AgencyProposal[]>("/v1/commercial/agency/proposals"),
      ]);
      setVacancies(vacancyList);
      setProposals(proposalList);
      setError(null);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Could not load agency data. This page needs an AGENCY_USER role at an organisation on the panel.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  async function withdraw(proposalId: string) {
    setBusyId(proposalId);
    try {
      await apiFetch(`/v1/commercial/agency/proposals/${proposalId}/withdraw`, { method: "POST" });
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not withdraw that proposal.");
    } finally {
      setBusyId(null);
    }
  }

  if (loading) return <p>Loading…</p>;

  return (
    <section>
      <h2>Agency portal</h2>
      {error && <p style={{ color: "#a33" }}>{error}</p>}

      <h3 style={{ fontSize: 15 }}>Vacancies open for sourcing</h3>
      <ul style={{ listStyle: "none", padding: 0 }}>
        {vacancies.map((v) => (
          <li key={v.id} style={{ border: "1px solid #ddd", borderRadius: 6, padding: 10, marginBottom: 8, fontSize: 13 }}>
            <strong>
              {v.roleTemplate.name} @ {v.facility.name}
            </strong>{" "}
            ({v.organisation.name})
            <div style={{ color: "#666" }}>
              {new Date(v.startAt).toLocaleString()} – {new Date(v.endAt).toLocaleString()} · {v.deliveryMode}
              {v.category && ` · ${v.category}`} · stage {v.sourcing.stage}
            </div>
          </li>
        ))}
        {vacancies.length === 0 && (
          <p style={{ color: "#666" }}>
            Nothing open to agencies right now — a vacancy in its direct-pool stage, or outside this agency's panel
            categories, is not listed.
          </p>
        )}
      </ul>
      <SubmitProposalForm vacancies={vacancies} onSubmitted={reload} />

      <h3 style={{ marginTop: 32, fontSize: 15 }}>Our proposals</h3>
      <ul style={{ listStyle: "none", padding: 0 }}>
        {proposals.map((p) => (
          <li key={p.id} style={{ border: "1px solid #ddd", borderRadius: 6, padding: 10, marginBottom: 8, fontSize: 13 }}>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <strong>{p.representedIdentity?.displayName ?? p.representedIdentity?.email}</strong>
              <span style={{ fontWeight: 600 }}>{p.status}</span>
            </div>
            {!p.registered && (
              <div style={{ color: "#a67c00", fontSize: 12 }}>
                Awaiting registration — becomes a candidate when {p.representedIdentity?.email} signs up.
              </div>
            )}
            <div style={{ fontSize: 12, color: "#666" }}>
              Candidate consent: <strong>{p.consent.status.toLowerCase()}</strong>
              {p.consent.status === "PENDING" && " (confirmation link emailed to the candidate)"}
            </div>
            {p.vacancy && (
              <div style={{ color: "#666" }}>
                {p.vacancy.roleTemplate} @ {p.vacancy.facility} · {new Date(p.vacancy.startAt).toLocaleDateString()}
              </div>
            )}
            {p.rateFeeSnapshot && (
              <div style={{ color: "#888", fontSize: 12 }}>
                {p.rateFeeSnapshot.feeModel}: {JSON.stringify(p.rateFeeSnapshot.terms)}
              </div>
            )}
            {p.status === "SUBMITTED" && (
              <button
                type="button"
                disabled={busyId === p.id}
                onClick={() => withdraw(p.id)}
                style={{ marginTop: 6, padding: "4px 8px" }}
              >
                {busyId === p.id ? "Withdrawing…" : "Withdraw"}
              </button>
            )}
          </li>
        ))}
        {proposals.length === 0 && <p style={{ color: "#666" }}>No proposals submitted yet.</p>}
      </ul>
    </section>
  );
}

function SubmitProposalForm({
  vacancies,
  onSubmitted,
}: {
  vacancies: AgencyVacancy[];
  onSubmitted: () => Promise<void>;
}) {
  const [vacancyId, setVacancyId] = useState("");
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [ahpraNumber, setAhpraNumber] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      // A name turns this into a represented-identity proposal for someone
      // not yet registered; without one, the email must already be a
      // practitioner on the platform.
      const representedCandidate = displayName ? { displayName, ...(ahpraNumber ? { ahpraNumber } : {}) } : undefined;
      await apiFetch("/v1/commercial/agency/proposals", {
        method: "POST",
        body: JSON.stringify({ vacancyId, email, ...(representedCandidate ? { representedCandidate } : {}) }),
      });
      setEmail("");
      setDisplayName("");
      setAhpraNumber("");
      await onSubmitted();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not submit this candidate.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      onSubmit={onSubmit}
      style={{ border: "1px dashed #bbb", borderRadius: 6, padding: 12, display: "flex", flexDirection: "column", gap: 8, maxWidth: 420 }}
    >
      <strong style={{ fontSize: 14 }}>Submit a candidate</strong>
      <p style={{ fontSize: 12, color: "#666", margin: 0 }}>
        A registered practitioner needs only their email. For someone not yet on the platform, add their name (and
        AHPRA number if known): the proposal waits until they register with that email.
      </p>
      <select value={vacancyId} onChange={(e) => setVacancyId(e.target.value)} required style={{ padding: 6 }}>
        <option value="">Select a vacancy…</option>
        {vacancies.map((v) => (
          <option key={v.id} value={v.id}>
            {v.roleTemplate.name} @ {v.facility.name} ({v.organisation.name})
          </option>
        ))}
      </select>
      <input
        type="email"
        placeholder="Candidate's email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        required
        style={{ padding: 6 }}
      />
      <input placeholder="Candidate's name (if not yet registered)" value={displayName} onChange={(e) => setDisplayName(e.target.value)} style={{ padding: 6 }} />
      <input placeholder="AHPRA number (optional)" value={ahpraNumber} onChange={(e) => setAhpraNumber(e.target.value)} style={{ padding: 6 }} />
      {error && <p style={{ color: "#a33", fontSize: 13, margin: 0 }}>{error}</p>}
      <button type="submit" disabled={submitting || vacancies.length === 0} style={{ padding: 8, alignSelf: "flex-start" }}>
        {submitting ? "Submitting…" : "Submit candidate"}
      </button>
    </form>
  );
}
