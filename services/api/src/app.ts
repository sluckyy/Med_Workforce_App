import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import cookie from "@fastify/cookie";
import { PostgresRateLimitStore } from "./modules/identity/rate-limit-store.js";
import { registerNotificationAdminRoutes } from "./modules/notifications/index.js";
import { env } from "./config/env.js";
import { prisma } from "./prisma.js";
import { registerIdentityModule } from "./modules/identity/index.js";
import { registerPassportModule } from "./modules/passport/index.js";
import { registerScopeModule } from "./modules/scope/index.js";
import { registerEligibilityModule } from "./modules/eligibility/index.js";
import { registerAssuranceModule } from "./modules/assurance/index.js";
import { registerExchangeModule } from "./modules/exchange/index.js";
import { registerCommercialModule } from "./modules/commercial/index.js";
import { registerTimesheetModule } from "./modules/timesheet/index.js";
import { registerSharingModule } from "./modules/sharing/index.js";
import { registerWorkforceAccessModule } from "./modules/workforceAccess/index.js";
import { registerFatigueModule } from "./modules/fatigue/index.js";
import { registerExperienceModule } from "./modules/experience/index.js";
import { registerPreferencesModule } from "./modules/preferences/index.js";

export function buildApp() {
  const app = Fastify({ logger: true });

  app.register(cors, {
    origin: env.corsAllowedOrigins.length > 0 ? env.corsAllowedOrigins : true,
    // The refresh-token cookie (modules/identity/session.ts) rides on
    // credentialed cross-origin requests from the web apps; the browser
    // only sends it to origins this list names.
    credentials: true,
  });
  app.register(multipart);
  // Cookie parsing for the refresh-token cookie. Unsigned on purpose: the
  // value is a high-entropy opaque token checked against its stored hash,
  // so a signature would add nothing.
  app.register(cookie);
  // Opt-in only: routes that accept a credential, a one-time token or an
  // OTP declare their own limits via `config.rateLimit` (see
  // modules/identity/routes.ts, modules/sharing/routes.ts,
  // modules/timesheet/routes.ts). Everything else is authenticated and
  // unlimited. Counts live in Postgres (modules/identity/rate-limit-store),
  // so they are shared across replicas; the account-level lockout in
  // modules/identity/lockout.ts is what bounds attempts against one
  // account regardless of source.
  app.register(rateLimit, {
    global: false,
    store: PostgresRateLimitStore,
    // A store error lets the request through (logged by Fastify) rather
    // than failing sign-in; see the store's doc comment.
    skipOnError: true,
    // Behind Container Apps ingress the socket peer is the proxy; the real
    // client is the first hop in X-Forwarded-For (set by the ingress, not
    // trusted from arbitrary clients because the ingress overwrites it).
    keyGenerator: (request) => {
      const forwarded = request.headers["x-forwarded-for"];
      const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0];
      return (first ?? request.ip).trim();
    },
    errorResponseBuilder: (_request, context) => ({
      error: `Too many attempts — try again in ${context.after}`,
      statusCode: 429,
    }),
  });

  // Response hardening for a JSON API: nothing here is a document a browser
  // should sniff, frame or cache. (The web apps' own policies live in
  // their nginx templates.)
  app.addHook("onSend", async (request, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    if (request.url.startsWith("/v1/")) reply.header("Cache-Control", "no-store");
  });

  // Routes are added once the plugins above have loaded: @fastify/rate-limit
  // attaches per-route limits from an onRoute hook, and a route registered
  // on the root instance before that hook exists is silently unlimited
  // (verified: without this wrapper, config.rateLimit on a route did
  // nothing). The modules still decorate and register against the root
  // instance, so nothing else about them changes.
  app.after(() => {
    registerIdentityModule(app);
    registerPassportModule(app);
    registerScopeModule(app);
    registerEligibilityModule(app);
    registerAssuranceModule(app);
    registerExchangeModule(app);
    registerCommercialModule(app);
    registerTimesheetModule(app);
    registerSharingModule(app);
    registerWorkforceAccessModule(app);
    registerFatigueModule(app);
    registerExperienceModule(app);
    registerPreferencesModule(app);
    registerNotificationAdminRoutes(app);
  });

  app.get("/health", async () => ({ status: "ok" }));

  app.get("/health/ready", async (_request, reply) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return { status: "ok" };
    } catch (err) {
      app.log.error(err);
      reply.code(503);
      return { status: "unavailable" };
    }
  });

  return app;
}
