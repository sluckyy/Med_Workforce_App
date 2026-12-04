/**
 * Sharing & Consent bounded context.
 *
 * Owns: CredentialShare, ShareItem, ShareAccessEvent — a doctor-built,
 * self-service bundle of their own credentials/endorsements, handed to an
 * external recipient who never has a platform account at all (same
 * accountless, token-gated pattern as modules/timesheet's approval link).
 * Does not own: organisation-issued scope authority.
 *
 * See docs/spec/01-technical-architecture-data-model-v0.2.docx §4, §21.
 *
 * Status: create a share from the doctor's own credentials/procedural
 * endorsements (ownership checked, never another practitioner's), with a
 * mandatory expiry and an optional OTP gate (a 6-digit code shown to the
 * doctor exactly once, bcrypt-hashed at rest — the doctor relays it to the
 * recipient themselves; the link is emailed via modules/notifications when
 * a recipient address was given, but the OTP deliberately never is, so the
 * two factors never travel in the same channel). The
 * recipient link (GET /v1/shares/view/:token) is itself high-entropy and
 * hashed at rest; every open/view/download/failed attempt is recorded as
 * a ShareAccessEvent, and the doctor can read that trail back
 * (GET /v1/shares/:id/access-log) and revoke the share immediately.
 * Status flips ACTIVE -> EXPIRED lazily on the next read past expiresAt,
 * on both the doctor's list and the recipient's link, rather than needing
 * a background job.
 *
 * A share's contents are frozen at creation (bundle.ts →
 * CredentialShare.snapshotJson): the recipient sees what the doctor shared
 * as the record stood then, never the live record, so a later edit,
 * expiry or revoked verification cannot change an already-issued share.
 * Shares created before snapshots existed fall back to a live read with a
 * null snapshotAt, which the page and the PDF both label. The PDF pack
 * (pdf.ts, GET /v1/shares/view/:token/pdf) renders that same snapshot,
 * watermarked on every page with the recipient, date and share
 * reference; an OTP share's download proves the code was cleared with the
 * short-lived viewToken the unlock response issues. Each download is a
 * DOWNLOAD access event in the doctor's log.
 *
 * Deliberately not built in this slice (documented gaps, not silent
 * ones): any notification channel other than email, and any delivery of
 * the OTP (by design — the doctor relays it); five wrong OTP codes revoke
 * the share rather than lock it (see routes.ts). Immigration/visa
 * evidence (RESTRICTED sensitivity) is never auto-included by any
 * convenience action — the doctor must select it item-by-item — but
 * nothing stops an explicit choice to include it, since it's the doctor's
 * own data to share.
 */
import type { FastifyInstance } from "fastify";
import { registerSharingRoutes } from "./routes.js";

export function registerSharingModule(app: FastifyInstance) {
  registerSharingRoutes(app);
}
