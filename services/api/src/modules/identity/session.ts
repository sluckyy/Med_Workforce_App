import type { FastifyReply, FastifyRequest } from "fastify";
import { REFRESH_TOKEN_TTL_MS } from "./tokens.js";

/**
 * How a session reaches the client.
 *
 * Browsers: the refresh token travels only in an httpOnly cookie, so no
 * script on the page can read it — the reason it is no longer in
 * localStorage. The cookie is Secure, SameSite=None (the web apps and the
 * API are different origins) and scoped to /v1/auth, so it is sent to the
 * refresh/logout endpoints and nowhere else. CSRF on those endpoints is
 * closed by requiring the X-Requested-With header: a cross-site form
 * cannot set it, and a cross-site fetch that does triggers a CORS
 * preflight, which only the allowed origins pass. The access token is
 * returned in the body and lives in memory on the client.
 *
 * Non-browser clients (integrations, test scripts) ask for body transport
 * by sending { "sessionTransport": "body" } with login/register/refresh;
 * they then receive the refresh token in the response and present it in
 * the body on refresh, exactly as before.
 */
export const REFRESH_COOKIE = "mwp_refresh";
export const CSRF_HEADER = "x-requested-with";

export function refreshCookieOptions() {
  return {
    httpOnly: true,
    secure: true,
    sameSite: "none" as const,
    path: "/v1/auth",
    maxAge: Math.floor(REFRESH_TOKEN_TTL_MS / 1000),
  };
}

export function wantsBodyTransport(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { sessionTransport?: unknown }).sessionTransport === "body";
}

// Shapes the session for the caller's transport: sets the cookie for
// browsers, or includes the refresh token in the body for the rest.
export function deliverSession(
  request: FastifyRequest,
  reply: FastifyReply,
  session: { accessToken: string; refreshToken: string },
): { accessToken: string; refreshToken?: string } {
  if (wantsBodyTransport(request.body)) return session;
  reply.setCookie(REFRESH_COOKIE, session.refreshToken, refreshCookieOptions());
  return { accessToken: session.accessToken };
}

export function clearRefreshCookie(reply: FastifyReply) {
  reply.clearCookie(REFRESH_COOKIE, { path: "/v1/auth", httpOnly: true, secure: true, sameSite: "none" });
}
