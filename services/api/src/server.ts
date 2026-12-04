import { buildApp } from "./app.js";
import { env } from "./config/env.js";
import { prisma } from "./prisma.js";
import { encryptLegacyMfaSecrets, mfaKeyConfigured } from "./modules/identity/mfa-crypto.js";

const app = buildApp();

app
  .listen({ port: env.port, host: "0.0.0.0" })
  .then(async () => {
    // Any TOTP secret still stored in plaintext is encrypted on the way up
    // (modules/identity/mfa-crypto.ts). Logged, never fatal: a failure here
    // leaves the secret readable by the lazy path, not the service down.
    if (!mfaKeyConfigured()) {
      app.log.warn("MFA_ENCRYPTION_KEY is not set: MFA enrolment is disabled and encrypted secrets are unreadable");
      return;
    }
    try {
      const n = await encryptLegacyMfaSecrets(prisma);
      if (n > 0) app.log.info({ count: n }, "encrypted legacy plaintext MFA secrets");
    } catch (err) {
      app.log.error(err, "MFA secret encryption sweep failed");
    }
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
