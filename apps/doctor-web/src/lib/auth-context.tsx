import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { apiFetch, clearSession, setSession, tryRefresh, ApiError } from "./api.js";

interface Membership {
  organisationId: string;
  role: string;
}

interface AuthUser {
  id: string;
  email: string;
  status: string;
  mfaEnabled: boolean;
  displayName: string | null;
  practitionerId: string | null;
  memberships: Membership[];
}

interface Session {
  user: { id: string; email: string; practitionerId: string | null };
  accessToken: string;
  remainingBackupCodes?: number;
}

interface MfaChallenge {
  mfaRequired: true;
  mfaChallengeToken: string;
}

interface AuthContextValue {
  user: AuthUser | null;
  loading: boolean;
  // Resolves to an MfaChallenge when the account has MFA enabled — the
  // caller must then collect a code and call mfaLogin. No session exists
  // yet at that point.
  login: (email: string, password: string) => Promise<MfaChallenge | void>;
  mfaLogin: (mfaChallengeToken: string, code: string) => Promise<{ remainingBackupCodes?: number }>;
  register: (email: string, password: string, displayName: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);

  const loadMe = useCallback(async () => {
    try {
      const me = await apiFetch<AuthUser>("/v1/auth/me");
      setUser(me);
    } catch {
      clearSession();
      setUser(null);
    }
  }, []);

  useEffect(() => {
    // The access token never survives a reload (memory only), so every
    // load asks the API for a fresh one against the httpOnly refresh
    // cookie. One request; a visitor with no cookie gets a 401 and the
    // sign-in screen.
    tryRefresh()
      .then((token) => (token ? loadMe() : undefined))
      .finally(() => setLoading(false));
  }, [loadMe]);

  const login = useCallback(
    async (email: string, password: string): Promise<MfaChallenge | void> => {
      const result = await apiFetch<Session | MfaChallenge>("/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      });
      if ("mfaRequired" in result) {
        return result;
      }
      setSession(result.accessToken);
      await loadMe();
    },
    [loadMe],
  );

  const mfaLogin = useCallback(
    async (mfaChallengeToken: string, code: string) => {
      const session = await apiFetch<Session>("/v1/auth/mfa/login", {
        method: "POST",
        body: JSON.stringify({ mfaChallengeToken, code }),
      });
      setSession(session.accessToken);
      await loadMe();
      return { remainingBackupCodes: session.remainingBackupCodes };
    },
    [loadMe],
  );

  const register = useCallback(
    async (email: string, password: string, displayName: string) => {
      const session = await apiFetch<Session>("/v1/auth/register", {
        method: "POST",
        body: JSON.stringify({ email, password, displayName }),
      });
      setSession(session.accessToken);
      await loadMe();
    },
    [loadMe],
  );

  const logout = useCallback(async () => {
    try {
      // The refresh token goes with the cookie; the API revokes it and
      // clears the cookie.
      await apiFetch("/v1/auth/logout", { method: "POST", body: "{}" });
    } catch {
      // Best-effort server-side revoke — clear the local session either way.
    }
    clearSession();
    setUser(null);
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, login, mfaLogin, register, logout, refreshUser: loadMe }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}

export { ApiError };
export type { AuthUser };
