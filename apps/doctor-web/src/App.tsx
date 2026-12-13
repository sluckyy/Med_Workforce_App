import { NavLink, Route, Routes, useLocation } from "react-router-dom";
import { AuthProvider, useAuth } from "./lib/auth-context.js";
import Login from "./pages/Login.js";
import Home from "./pages/Home.js";
import Passport from "./pages/Passport.js";
import CredentialDetail from "./pages/CredentialDetail.js";
import ShareBuilder from "./pages/ShareBuilder.js";
import Preferences from "./pages/Preferences.js";
import VacancyList from "./pages/VacancyList.js";
import VacancyDetail from "./pages/VacancyDetail.js";
import Booking from "./pages/Booking.js";
import Timesheet from "./pages/Timesheet.js";
import Experience from "./pages/Experience.js";
import Security from "./pages/Security.js";
import ApprovalPage from "./pages/ApprovalPage.js";
import ShareView from "./pages/ShareView.js";
import ForgotPassword from "./pages/ForgotPassword.js";
import ResetPassword from "./pages/ResetPassword.js";
import ProposalConsent from "./pages/ProposalConsent.js";

const nav = [
  { to: "/", label: "Home", end: true },
  { to: "/passport", label: "Passport" },
  { to: "/share", label: "Share builder" },
  { to: "/preferences", label: "Preferences" },
  { to: "/vacancy", label: "Vacancies" },
  { to: "/booking", label: "Booking" },
  { to: "/timesheet", label: "Timesheet" },
  { to: "/experience", label: "Experience" },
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
  // Neither the external timesheet approver (§24, §33) nor a credential
  // share recipient (§21) ever has a platform account — both paths have
  // to work with no login, so they're carved out of the auth gate below
  // rather than living inside the authenticated Routes.
  const isPublicRoute =
    location.pathname.startsWith("/approve/") ||
    location.pathname.startsWith("/shares/") ||
    location.pathname === "/forgot-password" ||
    location.pathname.startsWith("/reset-password/") ||
    location.pathname.startsWith("/represented/");

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", maxWidth: 720, margin: "0 auto", padding: 16 }}>
      {!isPublicRoute && (
        <header style={{ marginBottom: 24 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
            <h1 style={{ fontSize: 20 }}>Medical Workforce Passport — Doctor</h1>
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
      )}
      <main>
        {isPublicRoute ? (
          <Routes>
            <Route path="/approve/:token" element={<ApprovalPage />} />
            <Route path="/shares/:token" element={<ShareView />} />
            <Route path="/forgot-password" element={<ForgotPassword />} />
            <Route path="/reset-password/:token" element={<ResetPassword />} />
            <Route path="/represented/:token" element={<ProposalConsent />} />
          </Routes>
        ) : loading ? (
          <p>Loading…</p>
        ) : !user ? (
          <Login />
        ) : (
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/passport" element={<Passport />} />
            <Route path="/passport/credential/:id" element={<CredentialDetail />} />
            <Route path="/share" element={<ShareBuilder />} />
            <Route path="/preferences" element={<Preferences />} />
            <Route path="/vacancy" element={<VacancyList />} />
            <Route path="/vacancy/:id" element={<VacancyDetail />} />
            <Route path="/booking" element={<Booking />} />
            <Route path="/timesheet" element={<Timesheet />} />
            <Route path="/experience" element={<Experience />} />
            <Route path="/security" element={<Security />} />
          </Routes>
        )}
      </main>
    </div>
  );
}
