export const env = {
  port: Number(process.env.PORT ?? 8000),
  databaseUrl: process.env.DATABASE_URL ?? "",
  jwtSecretKey: process.env.JWT_SECRET_KEY ?? "",
  corsAllowedOrigins: (process.env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  azureStorageConnectionString: process.env.AZURE_STORAGE_CONNECTION_STRING ?? "",
  evidenceContainerName: process.env.EVIDENCE_CONTAINER_NAME ?? "evidence",
  // Public URL of the doctor-facing app, used to build links in outbound
  // notifications (share links, approval links). Empty disables link-bearing
  // notifications rather than emitting a broken relative URL.
  doctorWebUrl: (process.env.DOCTOR_WEB_URL ?? "").replace(/\/+$/, ""),
  // Public URL of the staff-facing app: staff invite and staff password
  // reset links point here. Falls back to the doctor app, whose public
  // routes also host the same pages, so a missing value degrades to a
  // working link on the wrong-looking host rather than no link at all.
  hospitalWebUrl: (process.env.HOSPITAL_WEB_URL ?? process.env.DOCTOR_WEB_URL ?? "").replace(/\/+$/, ""),
  // Azure Communication Services Email. Unset means "no provider": sends are
  // skipped and recorded as such (modules/notifications), never faked.
  acsConnectionString: process.env.ACS_CONNECTION_STRING ?? "",
  // 32-byte hex key for TOTP secrets at rest (modules/identity/mfa-crypto).
  // Unset means MFA enrolment is refused and encrypted secrets are
  // unreadable — fail closed, never plaintext.
  mfaEncryptionKey: process.env.MFA_ENCRYPTION_KEY ?? "",
  emailSender: process.env.EMAIL_SENDER ?? "",
};
