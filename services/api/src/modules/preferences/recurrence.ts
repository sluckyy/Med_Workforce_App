import { z } from "zod";

/**
 * Recurring availability. A block's startAt/endAt is the first occurrence
 * (the anchor); recurrenceJson says how it repeats. Every later occurrence
 * keeps the anchor's wall-clock start time and duration *in the block's
 * time zone*, so "every Tuesday 18:00–02:00 in Adelaide" stays at 18:00
 * local across the daylight-saving change rather than drifting an hour,
 * which is what naïvely adding 7×24h to a UTC instant would do.
 *
 * Strict schema: an unknown key or a misspelt weekday is a 400 at
 * authoring time, never a stored rule that silently never fires.
 */
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export const recurrenceSchema = z
  .object({
    frequency: z.enum(["DAILY", "WEEKLY"]),
    // Every N days / weeks. 1 = every; 2 = every second.
    interval: z.number().int().min(1).max(52).default(1),
    // WEEKLY only: which days of the week. The anchor's own weekday need
    // not be listed (then the anchor itself is the only occurrence in its
    // week that falls outside the pattern — it still occurs).
    byWeekday: z.array(z.enum(WEEKDAYS)).min(1).max(7).optional(),
    // Inclusive: an occurrence may start on this date, not after it.
    until: z.coerce.date().optional(),
    timeZone: z
      .string()
      .default("Australia/Adelaide")
      .refine((tz) => {
        try {
          Intl.DateTimeFormat("en-AU", { timeZone: tz });
          return true;
        } catch {
          return false;
        }
      }, "Unknown IANA time zone"),
  })
  .strict()
  .refine((r) => r.frequency !== "WEEKLY" || (r.byWeekday && r.byWeekday.length > 0), {
    message: "WEEKLY recurrence needs byWeekday",
    path: ["byWeekday"],
  });

export type Recurrence = z.infer<typeof recurrenceSchema>;

export interface Occurrence {
  startAt: Date;
  endAt: Date;
  // The explicit block itself, or one produced by its recurrence.
  recurring: boolean;
}

// ---- time-zone arithmetic (no library: Intl is enough) -------------------

interface WallClock {
  y: number;
  m: number; // 1-12
  d: number;
  h: number;
  mi: number;
  s: number;
}

const partsCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string) {
  let f = partsCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    partsCache.set(tz, f);
  }
  return f;
}

export function toWallClock(date: Date, tz: string): WallClock {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(date)) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return { y: p.year, m: p.month, d: p.day, h: p.hour % 24, mi: p.minute, s: p.second };
}

function wallClockAsUtcMs(w: WallClock): number {
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s);
}

// Offset of `tz` from UTC at the given instant, in ms (positive east).
function offsetAt(instant: number, tz: string): number {
  return wallClockAsUtcMs(toWallClock(new Date(instant), tz)) - instant;
}

// The instant at which the given wall clock occurs in `tz`. Two passes
// resolve the offset either side of a DST transition; in the (rare) gap
// where the wall clock does not exist the later offset wins, which is
// what clocks on the wall do too.
export function fromWallClock(w: WallClock, tz: string): Date {
  const guess = wallClockAsUtcMs(w);
  const first = guess - offsetAt(guess, tz);
  const second = guess - offsetAt(first, tz);
  return new Date(second);
}

function untilEndOfDay(until: Date, tz: string): number {
  return fromWallClock({ y: until.getUTCFullYear(), m: until.getUTCMonth() + 1, d: until.getUTCDate(), h: 23, mi: 59, s: 59 }, tz).getTime();
}

function addDays(w: WallClock, days: number): WallClock {
  const d = new Date(Date.UTC(w.y, w.m - 1, w.d + days));
  return { ...w, y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

function weekdayOf(w: WallClock): Weekday {
  return WEEKDAYS[new Date(Date.UTC(w.y, w.m - 1, w.d)).getUTCDay()];
}

// ---- expansion -----------------------------------------------------------

const MAX_OCCURRENCES = 2000;

/**
 * Occurrences of a block that overlap [rangeStart, rangeEnd). A block with
 * no recurrence yields itself (if it overlaps). The anchor occurrence is
 * always included when it overlaps, whatever byWeekday says.
 */
export function expandBlock(
  block: { startAt: Date; endAt: Date; recurrenceJson?: unknown },
  rangeStart: Date,
  rangeEnd: Date,
): Occurrence[] {
  const overlaps = (s: Date, e: Date) => s < rangeEnd && e > rangeStart;
  const out: Occurrence[] = [];
  if (overlaps(block.startAt, block.endAt)) out.push({ startAt: block.startAt, endAt: block.endAt, recurring: false });
  if (!block.recurrenceJson) return out;
  const parsed = recurrenceSchema.safeParse(block.recurrenceJson);
  // Unreadable stored recurrence: the anchor still counts, the pattern
  // does not — and the schema at authoring time is what makes this a
  // never-happens rather than a silent gap.
  if (!parsed.success) return out;
  const rec = parsed.data;
  const durationMs = block.endAt.getTime() - block.startAt.getTime();
  const tz = rec.timeZone;
  const anchor = toWallClock(block.startAt, tz);
  // `until` arrives as a date (midnight UTC from a date input); it means
  // "through the end of that calendar day in the rule's zone", so an
  // occurrence starting at 18:00 local on the until-date still counts.
  const untilMs = rec.until ? untilEndOfDay(rec.until, tz) : Number.POSITIVE_INFINITY;
  const stepDays = rec.frequency === "DAILY" ? rec.interval : 7 * rec.interval;
  const wanted = rec.frequency === "WEEKLY" ? new Set<Weekday>(rec.byWeekday) : null;

  // Walk candidate days from the anchor forward. For WEEKLY, each step
  // lands on the anchor's weekday `interval` weeks on, and the week's
  // other wanted days are offsets within that week.
  let base = anchor;
  for (let guard = 0; guard < MAX_OCCURRENCES; guard++) {
    const days: WallClock[] = [];
    if (wanted) {
      const baseDow = WEEKDAYS.indexOf(weekdayOf(base));
      for (let off = 0; off < 7; off++) {
        const day = addDays(base, off);
        if (wanted.has(WEEKDAYS[(baseDow + off) % 7])) days.push(day);
      }
    } else {
      days.push(base);
    }
    let pastRange = false;
    for (const day of days) {
      const start = fromWallClock(day, tz);
      if (start.getTime() <= block.startAt.getTime()) continue; // the anchor itself, already counted
      if (start.getTime() > untilMs) return out;
      if (start.getTime() >= rangeEnd.getTime()) {
        pastRange = true;
        break;
      }
      const end = new Date(start.getTime() + durationMs);
      if (overlaps(start, end)) out.push({ startAt: start, endAt: end, recurring: true });
      if (out.length >= MAX_OCCURRENCES) return out;
    }
    if (pastRange) return out;
    base = addDays(base, stepDays);
  }
  return out;
}

const DAY_NAMES: Record<Weekday, string> = { SU: "Sun", MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat" };

export function describeRecurrence(recurrenceJson: unknown): string | null {
  const parsed = recurrenceSchema.safeParse(recurrenceJson ?? undefined);
  if (!recurrenceJson || !parsed.success) return null;
  const r = parsed.data;
  const every = r.interval === 1 ? "" : ` ${r.interval}`;
  const unit = r.frequency === "DAILY" ? (r.interval === 1 ? "day" : "days") : r.interval === 1 ? "week" : "weeks";
  const days = r.byWeekday ? ` on ${r.byWeekday.map((d) => DAY_NAMES[d]).join(", ")}` : "";
  const until = r.until ? ` until ${r.until.toLocaleDateString("en-AU", { timeZone: r.timeZone, day: "numeric", month: "short", year: "numeric" })}` : "";
  return `Repeats every${every} ${unit}${days}${until} (${r.timeZone})`;
}
