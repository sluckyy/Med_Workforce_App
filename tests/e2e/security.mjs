import { launch, log, finish, api, register, login, psql, makeOrg, makeFacility, makeAdmin, inviteStaff, publishedRoleTemplate, API, DOCTOR, HOSPITAL, PASS, SUFFIX } from "./lib.mjs";

// ---- fixtures: a doctor, an admin's org, a pending staff invite, a reset link ----
const DOC_EMAIL = `e2e-sec-doc-${SUFFIX}@example.com`;
const DOC_PASS = PASS;
await register(DOC_EMAIL, "Dr E2E Security");
const org = makeOrg(`E2E Sec Hospital ${SUFFIX}`);
const admin = await makeAdmin(`e2e-sec-admin-${SUFFIX}@example.com`, org);
const STAFF_EMAIL = `e2e-sec-staff-${SUFFIX}@example.com`;
const invite = await api(`/v1/organisations/${org}/members`, { method: "POST", token: admin, body: { email: STAFF_EMAIL, displayName: "E2E Staffer", role: "SCOPE_APPROVER" } });
const INVITE_TOKEN = invite.inviteToken;
const resetUser = await register(`e2e-sec-reset-${SUFFIX}@example.com`, "Dr Reset");
const RESET_TOKEN = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
const resetHash = (await import("node:crypto")).createHash("sha256").update(RESET_TOKEN).digest("hex");
psql(`INSERT INTO "AccountToken" (id, "userId", purpose, "tokenHash", "expiresAt") VALUES (gen_random_uuid()::text, '${resetUser.user.id}', 'PASSWORD_RESET', '${resetHash}', now() + interval '1 hour');`);
const browser = await launch();
const NEWPASS = "browser-changed-password-1";

// ---- Doctor: forgot-password link + page -------------------------------
const dp = await browser.newPage();
dp.on("pageerror", (e) => console.log("[doctor pageerror]", e.message));
await dp.goto(`${DOCTOR}`);
await dp.getByRole("link", { name: "Forgot your password?" }).click();
await dp.waitForURL("**/forgot-password");
await dp.getByLabel("Email").fill("someone@example.com");
await dp.getByRole("button", { name: "Send reset link" }).click();
await dp.waitForSelector("text=a reset link is on its way", { timeout: 10000 });
log("doctor forgot-password page submits and shows the neutral confirmation", true);

// ---- Doctor: Security page — change password, then sign out everywhere ---
await dp.goto(`${DOCTOR}`);
await dp.getByLabel("Email").fill(DOC_EMAIL);
await dp.getByLabel("Password").fill(DOC_PASS);
await dp.getByRole("button", { name: "Sign in" }).click();
await dp.waitForSelector("text=Sign out", { timeout: 15000 });
await dp.getByRole("link", { name: "Security" }).click();
await dp.waitForSelector("text=Sign out everywhere", { timeout: 10000 });
await dp.getByLabel("Current password").fill("not-right-at-all-1");
await dp.getByLabel("New password").fill(NEWPASS);
await dp.getByRole("button", { name: "Change password" }).click();
await dp.waitForSelector("text=Current password is incorrect", { timeout: 10000 });
log("wrong current password is refused inline", true);
await dp.getByLabel("Current password").fill(DOC_PASS);
await dp.getByLabel("New password").fill(NEWPASS);
await dp.getByRole("button", { name: "Change password" }).click();
await dp.waitForSelector("text=Password changed. Every other device has been signed out.", { timeout: 10000 });
// still signed in after the change (fresh pair adopted)
await dp.getByRole("link", { name: "Passport", exact: true }).click();
await dp.waitForSelector("text=Sign out", { timeout: 10000 });
log("password changed and this tab stays signed in on the fresh session", !(await dp.getByRole("button", { name: "Sign in" }).count()));
await dp.goto(`${DOCTOR}/security`);
dp.once("dialog", (d) => d.accept());
await dp.getByRole("button", { name: "Sign out everywhere" }).click();
await dp.waitForSelector("text=Forgot your password?", { timeout: 10000 });
log("sign out everywhere returns to the sign-in screen", true);
await dp.getByLabel("Email").fill(DOC_EMAIL);
await dp.getByLabel("Password").fill(NEWPASS);
await dp.getByRole("button", { name: "Sign in" }).click();
await dp.waitForSelector("text=Sign out", { timeout: 15000 });
log("the new password signs in", true);

// ---- Doctor: reset-password page with a minted token --------------------
const rp = await browser.newPage();
rp.on("pageerror", (e) => console.log("[reset pageerror]", e.message));
await rp.goto(`${DOCTOR}/reset-password/${RESET_TOKEN}`);
await rp.locator("input[type=password]").nth(0).fill("reset-from-browser-pw-1");
await rp.locator("input[type=password]").nth(1).fill("reset-from-browser-pw-2");
await rp.getByRole("button", { name: "Set new password" }).click();
await rp.waitForSelector("text=don't match", { timeout: 5000 });
await rp.locator("input[type=password]").nth(1).fill("reset-from-browser-pw-1");
await rp.getByRole("button", { name: "Set new password" }).click();
await rp.waitForSelector("text=Your password has been changed", { timeout: 10000 });
log("reset-password page consumes the link and reports success", true);

// ---- Hospital: accept invite -------------------------------------------------
const hp = await browser.newPage();
hp.on("pageerror", (e) => console.log("[hospital pageerror]", e.message));
await hp.goto(`${HOSPITAL}/accept-invite/${INVITE_TOKEN}`);
await hp.waitForSelector("text=You have been given access", { timeout: 10000 });
const body = await hp.locator("section").innerText();
log("invite page shows the invitee's email and role", body.includes(STAFF_EMAIL) && body.toLowerCase().includes("scope approver"), body.slice(0, 160).replace(/\n/g, " | "));
await hp.locator("input[type=password]").nth(0).fill("staff-chosen-password-1");
await hp.locator("input[type=password]").nth(1).fill("staff-chosen-password-1");
await hp.getByRole("button", { name: "Set password and sign in" }).click();
await hp.waitForSelector("text=Sign out", { timeout: 15000 });
log("accepting the invite lands the staffer signed in on the dashboard", hp.url() === `${HOSPITAL}/` , hp.url());
await hp.goto(`${HOSPITAL}/accept-invite/${INVITE_TOKEN}`);
await hp.waitForSelector("text=invalid, has already been used, or has expired", { timeout: 10000 });
log("a used invite link is reported as such", true);
await hp.goto(`${HOSPITAL}/forgot-password`);
await hp.waitForSelector("text=Reset your password", { timeout: 10000 });
log("hospital app serves the forgot-password page", true);

await browser.close();
finish("SECURITY");
