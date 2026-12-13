/**
 * Agency & Commercial bounded context.
 *
 * Owns: Agency, AgencyAgreement, AgencyProposal, SourcingException,
 * PractitionerAgencyRelationship, and Placement (v0.3 addendum §3 — the
 * aggregate above Booking for non-contiguous block/on-call engagements).
 * Commercial terms are always versioned (AgencyAgreement rows, never
 * mutated in place) and booking-level costs are snapshotted at engagement
 * time onto Booking.commercialSnapshotJson — see modules/exchange's select
 * handler, which does the snapshotting since that's where the engagement
 * actually happens. Never a single live-reference percentage.
 * Does not own: payroll.
 *
 * See docs/spec/01-technical-architecture-data-model-v0.2.docx §4, §19, §25.
 *
 * Status: panel administration (register/suspend an agency, author its fee
 * agreements — PROCUREMENT), the agency-side proposal loop (browse
 * sourcing-open vacancies, submit a candidate who is already a registered
 * practitioner, withdraw), the staff-side review/decline loop, sourcing
 * exceptions, and Placement CRUD.
 *
 * Sourcing cascade (sourcing.ts): a SourcingPolicy is an ordered list of
 * audience stages (DIRECT_POOL, PANEL_AGENCY, ALL) with durations; when a
 * vacancy with a policy opens for candidates a SourcingRun starts in the
 * first stage, stages roll forward lazily on read as their durations
 * elapse, and staff can advance one early. The current stage is what
 * gates direct applications (modules/exchange) and agency proposals and
 * what the agency portal lists. A vacancy with no policy is one ALL
 * stage — the pre-cascade behaviour.
 *
 * Category matching (agreements.ts): RoleTemplate.category, overridable
 * by Vacancy.category, is matched against Agency.categoriesJson (an
 * agency with none listed covers everything) to decide whether an agency
 * may propose, and against AgencyAgreement.category to pick the fee
 * agreement snapshotted onto a proposal and a booking — a matching
 * category wins, the agency's general (uncategorised) terms are the
 * fallback, a different category never applies.
 *
 * Represented identity: an agency may propose someone who is not yet a
 * registered practitioner by giving representedCandidate details. The
 * proposal carries the vacancy and the email directly and has no
 * Candidate row until that person registers with that email, at which
 * point resolveRepresentedProposals (called from registration) creates
 * the AGENCY_PROPOSED candidacy and links it. Until then the proposal is
 * visible to staff as unregistered and cannot be assessed or selected.
 *
 * Panel notification (panel-notify.ts): when a cascade stage admitting
 * agencies is entered — on open, timed roll-forward or staff advance —
 * every ELIGIBLE agency whose categories cover the engagement is emailed
 * through its AGENCY_USER accounts, once per stage (marked on the run's
 * history). Candidate consent: every agency proposal emails the candidate
 * a link to confirm or decline being put forward; a decline withdraws
 * the proposal, and staff and agency views show the consent status.
 * Agency performance (GET /v1/commercial/agencies/performance): per
 * agency over a window — proposals by outcome, fill rate, median hours
 * from open-to-agencies to submission, bookings and average fee percent.
 *
 * Deliberately not built (documented gaps): a cancelled vacancy does not
 * notify agencies with open proposals; performance figures are not
 * suppressed below a minimum count (they are commercial, not personal,
 * and read only by procurement, finance and workforce roles).
 */
import type { FastifyInstance } from "fastify";
import { registerCommercialRoutes } from "./routes.js";

export function registerCommercialModule(app: FastifyInstance) {
  registerCommercialRoutes(app);
}

export { findActiveAgreement } from "./agreements.js";
