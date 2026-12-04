import { getApiBaseUrl } from "../config.js";

// Session storage. The access token (15 minutes) lives only in this module
// variable, so a page reload forgets it; the refresh token is never seen
// by this code at all — the API keeps it in an httpOnly cookie scoped to
// its /v1/auth routes (see modules/identity/session.ts) and the browser
// sends it along with the refresh call below. A script injected into the
// page therefore cannot read anything that outlives the tab. Earlier
// builds kept both tokens in localStorage; any such leftovers are removed
// on load, and the user simply signs in again once.
let accessToken: string | null = null;
try {
  for (const key of ["medworkforce.accessToken", "medworkforce.refreshToken"]) localStorage.removeItem(key);
} catch {
  // storage unavailable (private mode, blocked) — nothing to clear
}

export function getAccessToken(): string | null {
  return accessToken;
}

export function setSession(token: string) {
  accessToken = token;
}

export function clearSession() {
  accessToken = null;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: unknown,
  ) {
    super(typeof body === "object" && body && "error" in body ? String((body as { error: unknown }).error) : `Request failed (${status})`);
  }
}

async function rawFetch(path: string, options: RequestInit, token: string | null) {
  const headers = new Headers(options.headers);
  // Only set this when there's actually a body — Fastify's JSON body
  // parser rejects an empty body sent with Content-Type: application/json
  // (FST_ERR_CTP_EMPTY_JSON_BODY), which broke every body-less action
  // (approve, publish, suspend, withdraw, ...) until caught by browser
  // testing rather than just curl (curl/requests don't set this header
  // unless a body is actually given). A FormData body (evidence upload) is
  // the other exception — the browser must set its own multipart boundary,
  // so this must not stomp on that either.
  if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);
  // The API's cookie-based refresh and logout require this header as the
  // CSRF control: a cross-site form cannot send a custom header, and a
  // cross-site fetch that does is preflighted and refused by CORS.
  headers.set("X-Requested-With", "fetch");
  // credentials: include sends the refresh cookie — only to the API's
  // /v1/auth paths, by the cookie's own scope.
  return fetch(`${getApiBaseUrl()}${path}`, { ...options, headers, credentials: "include" });
}

let refreshInFlight: Promise<string | null> | null = null;

// Mints a new access token from the cookie-held refresh token. Concurrent
// callers share one request so a burst of 401s cannot rotate the cookie
// several times at once (the second rotation would trip reuse detection).
export function tryRefresh(): Promise<string | null> {
  if (!refreshInFlight) {
    refreshInFlight = (async () => {
      try {
        const res = await rawFetch("/v1/auth/refresh", { method: "POST", body: "{}" }, null);
        if (!res.ok) {
          clearSession();
          return null;
        }
        const data = (await res.json()) as { accessToken: string };
        setSession(data.accessToken);
        return data.accessToken;
      } catch {
        return null;
      } finally {
        refreshInFlight = null;
      }
    })();
  }
  return refreshInFlight;
}

// Authenticated request helper: attaches the access token, and on a 401
// (expired access token) transparently refreshes and retries exactly once
// before giving up. Callers never see the refresh happen.
export async function apiFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  let token = getAccessToken();
  let res = await rawFetch(path, options, token);
  if (res.status === 401 && token) {
    token = await tryRefresh();
    if (token) {
      res = await rawFetch(path, options, token);
    }
  }
  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // non-JSON error body; leave body null
    }
    throw new ApiError(res.status, body);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}
