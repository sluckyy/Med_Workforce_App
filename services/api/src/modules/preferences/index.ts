import type { FastifyInstance } from "fastify";
import { registerPreferencesRoutes } from "./routes.js";

/**
 * Practitioner Preferences bounded context.
 *
 * Owns: PractitionerPreference (sites/roles and exclusions, confidential
 * rate floors, travel, accommodation, agency relationships, delivery mode,
 * notification channels) and Availability.
 * Does not own: matching or eligibility. modules/exchange reads these to
 * mark an open vacancy excluded (a SITE/ROLE the doctor said no to) or
 * preferred (delivery mode matches) — advisory only, it never changes the
 * eligibility verdict. The one hard link into eligibility is that an
 * UNAVAILABLE Availability block fails the AVAILABILITY evaluator for an
 * overlapping vacancy window. modules/notifications honours a NOTIFICATION
 * preference with channel "none" as an opt-out of doctor-targeted email.
 *
 * INVARIANT: preferences are only ever returned to the owning practitioner.
 * No staff, organisation or agency route reads them, so a RATE floor stays
 * a private floor rather than a negotiating signal, and audit events record
 * the dimension touched but never the value.
 *
 * Recurring availability (recurrence.ts): a block's startAt/endAt is the
 * first occurrence and recurrenceJson — strict schema: DAILY or WEEKLY,
 * interval, byWeekday, until, IANA timeZone — says how it repeats, each
 * occurrence keeping the anchor's wall-clock time in that zone across
 * daylight-saving changes. availability.ts expands blocks over a range
 * and is the single path both the AVAILABILITY eligibility evaluator and
 * the vacancy matcher (modules/exchange) use, so "every Tuesday night"
 * blocks a Tuesday-night vacancy months out in both places. GET
 * /v1/practitioners/me/availability/occurrences is the calendar view of
 * the same expansion.
 *
 * Documented gaps: TENTATIVE blocks inform nothing (neither a gate nor a
 * signal — their meaning is not yet agreed); SITE/ROLE targets are free text
 * matched by name or code, not a referential join; REGION, RATE, TRAVEL and
 * ACCOMMODATION have nothing on a Vacancy to match against yet; NOTIFICATION
 * quiet hours have no effect because email is the only channel.
 */
export function registerPreferencesModule(app: FastifyInstance) {
  registerPreferencesRoutes(app);
}
