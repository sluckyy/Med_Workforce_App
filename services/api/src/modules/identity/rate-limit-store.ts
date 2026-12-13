import type { FastifyRateLimitOptions, FastifyRateLimitStore } from "@fastify/rate-limit";
import { prisma } from "../../prisma.js";

/**
 * A Postgres-backed store for @fastify/rate-limit, so a per-IP limit counts
 * across every API replica rather than per process. One upsert per hit:
 * the bucket's window is reset when it has expired, otherwise its count is
 * incremented, and the remaining time to live comes back with it. Rows are
 * keyed by route and client; expired ones are swept by the email worker's
 * tick (modules/notifications/queue.ts).
 *
 * Registered with skipOnError, so a database hiccup lets the request
 * through rather than turning a slow sign-in into a 500 — the account
 * lockout (lockout.ts) still bounds attempts against any one account.
 */
// The plugin passes its merged options (global ones, then the route's
// config.rateLimit, plus routeInfo); its exported options type is empty,
// so the two fields this store reads are typed here.
interface StoreOptions {
  timeWindow?: number | string;
  routeInfo?: { method?: string; url?: string };
}

export class PostgresRateLimitStore implements FastifyRateLimitStore {
  private readonly timeWindowMs: number;
  private readonly routeKey: string;

  private readonly options: StoreOptions;

  constructor(options: FastifyRateLimitOptions) {
    this.options = options as StoreOptions;
    const tw = this.options.timeWindow;
    this.timeWindowMs = typeof tw === "number" ? tw : typeof tw === "string" ? parseWindow(tw) : 60_000;
    this.routeKey = this.options.routeInfo ? `${this.options.routeInfo.method ?? ""} ${this.options.routeInfo.url ?? ""}` : "global";
  }

  incr(key: string, callback: (error: Error | null, result?: { current: number; ttl: number }) => void): void {
    prisma
      .$queryRaw<Array<{ count: number; ttl: number }>>`
        INSERT INTO "RateLimitBucket" ("routeKey", "key", "count", "expiresAt")
        VALUES (${this.routeKey}, ${key}, 1, now() + (${this.timeWindowMs}::int * interval '1 millisecond'))
        ON CONFLICT ("routeKey", "key") DO UPDATE SET
          "count" = CASE WHEN "RateLimitBucket"."expiresAt" <= now() THEN 1 ELSE "RateLimitBucket"."count" + 1 END,
          "expiresAt" = CASE WHEN "RateLimitBucket"."expiresAt" <= now()
            THEN now() + (${this.timeWindowMs}::int * interval '1 millisecond')
            ELSE "RateLimitBucket"."expiresAt" END
        RETURNING "count", (EXTRACT(EPOCH FROM ("expiresAt" - now())) * 1000)::int AS ttl`
      .then((rows) => {
        const row = rows[0];
        callback(null, { current: Number(row?.count ?? 1), ttl: Math.max(0, Number(row?.ttl ?? this.timeWindowMs)) });
      })
      .catch((err: Error) => callback(err));
  }

  child(routeOptions: FastifyRateLimitOptions): FastifyRateLimitStore {
    return new PostgresRateLimitStore({ ...this.options, ...(routeOptions as StoreOptions) } as FastifyRateLimitOptions);
  }
}

// "1 minute", "15 minutes", "1 hour" — the forms this codebase uses.
function parseWindow(s: string): number {
  const m = /^(\d+)\s*(second|minute|hour|day)s?$/.exec(s.trim());
  if (!m) return 60_000;
  const n = Number(m[1]);
  return n * { second: 1_000, minute: 60_000, hour: 3_600_000, day: 86_400_000 }[m[2] as "second" | "minute" | "hour" | "day"];
}
