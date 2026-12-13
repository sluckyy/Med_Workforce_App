import { NavLink, Route, Routes, useLocation } from "react-router-dom";
import { AuthProvider, useAuth } from "./lib/auth-context.js";
import Login from "./pages/Login.js";
import ForgotPassword from "./pages/ForgotPassword.js";
import ResetPassword from "./pages/ResetPassword.js";
import AcceptInvite from "./pages/AcceptInvite.js";
import AgencyPerformance from "./pages/AgencyPerformance.js";
import Dashboard from "./pages/Dashboard.js";
import VacancyEditor from "./pages/VacancyEditor.js";
import CandidateComparison from "./pages/CandidateComparison.js";
import ScopeView from "./pages/ScopeView.js";
import AssuranceQueue from "./pages/AssuranceQueue.js";
import ExperienceDashboard from "./pages/ExperienceDashboard.js";
import Security from "./pages/Security.js";
import Agencies from "./pages/Agencies.js";
import AgencyPortal from "./pages/AgencyPortal.js";
import AgencyProposals from "./pages/AgencyProposals.js";
import Placements from "./pages/Placements.js";
import Timesheets from "./pages/Timesheets.js";
import WorkforceAccess from "./pages/WorkforceAccess.js";
import FatigueSafety from "./pages/FatigueSafety.js";

const nav = [
  { to: "/", label: "Dashboard", end: true },
  { to: "/vacancy-editor", label: "Vacancy editor" },
  { to: "/candidates", label: "Candidate comparison" },
  { to: "/agency-proposals", label: "Agency proposals" },
  { to: "/scope", label: "Credential / scope view" },
  { to: "/assurance", label: "Assurance queue" },
  { to: "/timesheets", label: "Timesheets" },
  { to: "/experience", label: "Experience dashboard" },
  { to: "/agencies", label: "Agency panel" },
  { to: "/agency-performance", label: "Agency performance" },
  { to: "/agency-portal", label: "Agency portal" },
  { to: "/placements", label: "Placements" },
  { to: "/workforce-access", label: "Workforce Access" },
  { to: "/fatigue-safety", label: "Fatigue & Safety" },
  { to: "/security", label: "Security" },
];

export default function App() {
  return (
    <AuthProvider>
      <Shell />
    </AuthProvider>
  );
}

function Shell() {
  const { user, loading, logout } = useAuth();
  const location = useLocation();
  // Account bootstrap pages have no session yet by definition (an invitee
  // has no password; a reset is for someone locked out), so they sit
  // outside the auth gate below — same carve-out doctor-web makes for its
  // accountless approver and share-recipient pages.
  const isPublicRoute =
    location.pathname === "/forgot-password" ||
    location.pathname.startsWith("/reset-password/") ||
    location.pathname.startsWith("/accept-invite/");

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", maxWidth: 720, margin: "0 auto", padding: 16 }}>
      <header style={{ marginBottom: 24 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
          <h1 style={{ fontSize: 20 }}>Medical Workforce Exchange — Hospital</h1>
          {user && (
            <button
              type="button"
              onClick={() => void logout()}
              style={{ background: "none", border: "none", textDecoration: "underline", cursor: "pointer", fontSize: 13 }}
            >
              Sign out ({user.displayName ?? user.email})
            </button>
          )}
        </div>
        {user && (
          <nav style={{ display: "flex", flexWrap: "wrap", gap: 12, marginTop: 8 }}>
            {nav.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                style={({ isActive }) => ({
                  textDecoration: isActive ? "underline" : "none",
                  fontWeight: isActive ? 600 : 400,
                })}
              >
                {item.label}
              </NavLink>
            ))}
          </nav>
        )}
      </header>
      <main>
        {isPublicRoute ? (
          <Routes>
            <Route path="/forgot-password" element={<ForgotPassword />} />
            <Route path="/reset-password/:token" element={<ResetPassword />} />
            <Route path="/accept-invite/:token" element={<AcceptInvite />} />
          </Routes>
        ) : loading ? (
          <p>Loading…</p>
        ) : !user ? (
          <Login />
        ) : (
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/vacancy-editor" element={<VacancyEditor />} />
            <Route path="/candidates" element={<CandidateComparison />} />
            <Route path="/scope" element={<ScopeView />} />
            <Route path="/assurance" element={<AssuranceQueue />} />
            <Route path="/timesheets" element={<Timesheets />} />
            <Route path="/experience" element={<ExperienceDashboard />} />
            <Route path="/agencies" element={<Agencies />} />
            <Route path="/agency-performance" element={<AgencyPerformance />} />
            <Route path="/agency-portal" element={<AgencyPortal />} />
            <Route path="/agency-proposals" element={<AgencyProposals />} />
            <Route path="/placements" element={<Placements />} />
            <Route path="/workforce-access" element={<WorkforceAccess />} />
            <Route path="/fatigue-safety" element={<FatigueSafety />} />
            <Route path="/security" element={<Security />} />
          </Routes>
        )}
      </main>
    </div>
  );
}
