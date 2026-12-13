import { useCallback, useEffect, useState } from "react";
import { apiFetch, ApiError } from "../lib/api.js";

interface Row {
  agencyId: string;
  agencyName: string;
  panelStatus: string;
  categories: string[] | null;
  proposals: { submitted: number; accepted: number; declined: number; withdrawn: number; represented: number; consentConfirmed: number; consentDeclined: number };
  fillRate: number | null;
  medianResponseHours: number | null;
  bookings: number;
  averageFeePercent: number | null;
}

// AN-003: how each panel agency is performing over a window. Commercial
// figures for procurement, finance and workforce staff; nothing here is
// about an individual practitioner.
export default function AgencyPerformance() {
  const [days, setDays] = useState(90);
  const [rows, setRows] = useState<Row[]>([]);
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const to = new Date();
      const from = new Date(to.getTime() - days * 24 * 3_600_000);
      const r = await apiFetch<{ from: string; to: string; agencies: Row[] }>(`/v1/commercial/agencies/performance?from=${from.toISOString()}&to=${to.toISOString()}`);
      setRows(r.agencies);
      setRange({ from: r.from, to: r.to });
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load agency performance.");
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const fmt = (n: number | null, suffix = "") => (n === null ? "—" : `${n}${suffix}`);

  return (
    <section>
      <h2>Agency performance</h2>
      <p style={{ fontSize: 12, color: "#666" }}>
        Per panel agency: proposals by outcome, fill rate (accepted ÷ submitted), median hours from a vacancy opening to
        agencies until the proposal came in, bookings carrying that agency's terms, and the average fee on them.
        {range && ` Window: ${new Date(range.from).toLocaleDateString()} – ${new Date(range.to).toLocaleDateString()}.`}
      </p>
      <label style={{ fontSize: 13 }}>
        Window{" "}
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} style={{ padding: 4 }}>
          <option value={30}>last 30 days</option>
          <option value={90}>last 90 days</option>
          <option value={365}>last year</option>
        </select>
      </label>
      {error && <p style={{ color: "#a33" }}>{error}</p>}
      {loading ? (
        <p>Loading…</p>
      ) : (
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, marginTop: 12 }}>
          <thead>
            <tr style={{ textAlign: "left", borderBottom: "2px solid #ddd" }}>
              <th style={{ padding: 6 }}>Agency</th>
              <th style={{ padding: 6 }}>Submitted</th>
              <th style={{ padding: 6 }}>Accepted</th>
              <th style={{ padding: 6 }}>Declined</th>
              <th style={{ padding: 6 }}>Withdrawn</th>
              <th style={{ padding: 6 }}>Fill rate</th>
              <th style={{ padding: 6 }}>Median response</th>
              <th style={{ padding: 6 }}>Consent</th>
              <th style={{ padding: 6 }}>Bookings</th>
              <th style={{ padding: 6 }}>Avg fee</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.agencyId} style={{ borderBottom: "1px solid #eee" }}>
                <td style={{ padding: 6 }}>
                  <strong>{r.agencyName}</strong>
                  <div style={{ fontSize: 11, color: "#666" }}>
                    {r.panelStatus}
                    {r.categories && r.categories.length > 0 && ` · ${r.categories.join(", ")}`}
                  </div>
                </td>
                <td style={{ padding: 6 }}>{r.proposals.submitted}</td>
                <td style={{ padding: 6 }}>{r.proposals.accepted}</td>
                <td style={{ padding: 6 }}>{r.proposals.declined}</td>
                <td style={{ padding: 6 }}>{r.proposals.withdrawn}</td>
                <td style={{ padding: 6 }}>{fmt(r.fillRate, "%")}</td>
                <td style={{ padding: 6 }}>{fmt(r.medianResponseHours, "h")}</td>
                <td style={{ padding: 6 }} title="confirmed / declined by the candidate">
                  {r.proposals.consentConfirmed} ✓ / {r.proposals.consentDeclined} ✗
                </td>
                <td style={{ padding: 6 }}>{r.bookings}</td>
                <td style={{ padding: 6 }}>{fmt(r.averageFeePercent, "%")}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={10} style={{ padding: 12, color: "#666" }}>
                  No agencies on the panel.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </section>
  );
}
