import { launch, log, finish, api, register, login, psql, makeOrg, makeFacility, makeAdmin, inviteStaff, publishedRoleTemplate, API, DOCTOR, HOSPITAL, PASS, SUFFIX } from "./lib.mjs";

// ---- fixtures: a doctor with one credential, a legacy (snapshot-less) share and an OTP share ----
const doc = await register(`e2e-share-doc-${SUFFIX}@example.com`, "Dr E2E Share");
const cred = await api("/v1/passport/credentials", { method: "POST", token: doc.accessToken, body: { definitionCode: "TRAINING_ALS", issuer: "Resus Council", referenceNumber: "ALS-E2E" } });
const plain = await api("/v1/shares", { method: "POST", token: doc.accessToken, body: { recipientLabel: "E2E Recipient", expiresInHours: 24, otpRequired: false, items: [{ itemType: "CREDENTIAL", itemId: cred.id }] } });
psql(`UPDATE "CredentialShare" SET "snapshotJson" = NULL, "snapshotAt" = NULL WHERE id = '${plain.id}';`);
const otp = await api("/v1/shares", { method: "POST", token: doc.accessToken, body: { recipientLabel: "E2E Agency", expiresInHours: 24, otpRequired: true, items: [{ itemType: "CREDENTIAL", itemId: cred.id }] } });
const SHARE_TOKEN = plain.shareToken, OTP_TOKEN = otp.shareToken, OTP_CODE = otp.otpCode;
const browser = await launch();
const ctx = await browser.newContext({ acceptDownloads: true });

// Plain share (this one was reset to a legacy, snapshot-less share by the API test)
const p = await ctx.newPage();
p.on("pageerror", (e) => console.log("[pageerror]", e.message));
await p.goto(`${DOCTOR}/shares/${SHARE_TOKEN}`);
await p.waitForSelector("text=Shared credentials", { timeout: 15000 });
const text = await p.locator("section").innerText();
log("legacy share is labelled as a live view", text.includes("Live view: this share predates snapshots"), text.slice(0, 120).replace(/\n/g, " | "));
log("practitioner name is shown", text.includes("Practitioner:"));
const [dl] = await Promise.all([p.waitForEvent("download", { timeout: 15000 }), p.getByRole("link", { name: "Download PDF pack" }).click()]);
const name = dl.suggestedFilename();
const path = await dl.path();
const head = (await import("node:fs")).readFileSync(path).subarray(0, 5).toString();
log("Download PDF pack delivers a .pdf attachment", name.startsWith("credential-pack-") && name.endsWith(".pdf") && head === "%PDF-", `${name} ${head}`);

// OTP share: unlock, then the link carries the access token
const q = await ctx.newPage();
q.on("pageerror", (e) => console.log("[pageerror]", e.message));
await q.goto(`${DOCTOR}/shares/${OTP_TOKEN}`);
await q.waitForSelector("text=Enter your one-time code", { timeout: 15000 });
await q.getByPlaceholder("123456").fill(OTP_CODE);
await q.getByRole("button", { name: "View" }).click();
await q.waitForSelector("text=Snapshot taken", { timeout: 15000 });
log("OTP share shows the snapshot note after unlock", true);
const href = await q.getByRole("link", { name: "Download PDF pack" }).getAttribute("href");
log("PDF link carries the access token for the OTP share", /\/pdf\?access=/.test(href ?? ""), (href ?? "").slice(-40));
const [dl2] = await Promise.all([q.waitForEvent("download", { timeout: 15000 }), q.getByRole("link", { name: "Download PDF pack" }).click()]);
log("...and the download succeeds", dl2.suggestedFilename().endsWith(".pdf"), dl2.suggestedFilename());

await browser.close();
finish("SHARING");
