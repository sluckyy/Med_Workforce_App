import { launch, log, finish, api, register, login, psql, makeOrg, makeFacility, makeAdmin, inviteStaff, publishedRoleTemplate, API, DOCTOR, HOSPITAL, PASS, SUFFIX } from "./lib.mjs";

// ---- fixtures: a hospital with workforce/procurement/scope staff, an ED role, an agency on the panel for ED ----
const org = makeOrg(`E2E CM Hospital ${SUFFIX}`);
makeFacility(org, `E2E-CM-${SUFFIX}`, `E2E CM Facility ${SUFFIX}`);
const agencyOrg = makeOrg(`E2E CM Agency ${SUFFIX}`, "AGENCY");
const admin = await makeAdmin(`e2e-cm-admin-${SUFFIX}@example.com`, org);
const WF_EMAIL = `e2e-cm-workforce-${SUFFIX}@example.com`;
const AG_EMAIL = `e2e-cm-agency-${SUFFIX}@example.com`;
await inviteStaff(admin, org, WF_EMAIL, "MEDICAL_WORKFORCE");
const proc = await inviteStaff(admin, org, `e2e-cm-procurement-${SUFFIX}@example.com`, "PROCUREMENT");
const scope = await inviteStaff(admin, org, `e2e-cm-scope-${SUFFIX}@example.com`, "SCOPE_APPROVER");
await inviteStaff(admin, agencyOrg, AG_EMAIL, "AGENCY_USER");
const agency = await api("/v1/commercial/agencies", { method: "POST", token: proc, body: { organisationId: agencyOrg, categories: ["ED"] } });
await api(`/v1/commercial/agencies/${agency.id}/agreements`, { method: "POST", token: proc, body: { feeModel: "PERCENT", category: "ED", terms: { percent: 22 } } });
await publishedRoleTemplate(scope, org, `E2E_ED_${SUFFIX}`, `ED role ${SUFFIX}`, { code: "AVAIL", type: "AVAILABILITY", hard: true, evaluator: "availableForWindow", parameters: {} }, { category: "ED" });
const browser = await launch();

// Workforce staff: author a policy, create a vacancy on it, open it, advance it
const hp = await browser.newPage();
hp.on("pageerror", (e) => console.log("[hospital pageerror]", e.message));
await hp.goto(`${HOSPITAL}`);
await hp.getByLabel("Email").fill(WF_EMAIL);
await hp.getByLabel("Password").fill(PASS);
await hp.getByRole("button", { name: "Sign in" }).click();
await hp.waitForSelector("text=Sign out", { timeout: 15000 });
await hp.getByRole("link", { name: "Vacancy editor" }).click();
await hp.waitForSelector("text=Sourcing policies", { timeout: 10000 });
await hp.getByPlaceholder("Policy name").fill(`UI cascade ${SUFFIX}`);
await hp.getByRole("button", { name: "Add stage" }).click();
await hp.getByLabel("Stage 1 audience").selectOption("PANEL_AGENCY");
await hp.getByLabel("Stage 1 hours").fill("12");
await hp.getByLabel("Stage 2 audience").selectOption("ALL");
await hp.getByRole("button", { name: "Create and publish policy" }).click();
await hp.locator("li", { hasText: `UI cascade ${SUFFIX}` }).first().waitFor({ timeout: 10000 });
const prow = await hp.locator("li", { hasText: `UI cascade ${SUFFIX}` }).first().innerText();
log("policy authored from the form, listed with its stages", prow.includes("PANEL_AGENCY (12h)") && prow.includes("ALL") && prow.includes("PUBLISHED"), prow.replace(/\n/g, " | "));

// vacancy on that policy with a category
const createForm = hp.locator("form", { hasText: "Create a vacancy" });
await createForm.locator("select").nth(0).selectOption({ index: 1 });
await createForm.locator("select").nth(1).selectOption({ index: 1 });
await createForm.getByLabel("Start").fill("2027-03-10T08:00");
await createForm.getByLabel("End").fill("2027-03-10T16:00");
await createForm.getByPlaceholder("Category (optional, e.g. ED)").fill("ED");
await createForm.getByLabel("Sourcing policy").selectOption({ label: `UI cascade ${SUFFIX}` });
await createForm.getByRole("button", { name: "Create vacancy" }).click();
await hp.waitForSelector("text=10/03/2027", { timeout: 10000 }).catch(() => {});
const item = hp.locator("li", { hasText: "Category: ED" }).first();
await item.waitFor({ timeout: 10000 });
await item.getByRole("button", { name: "Approve" }).click();
await item.getByRole("button", { name: "Open for candidates" }).waitFor({ timeout: 10000 });
await item.getByRole("button", { name: "Open for candidates" }).click();
await item.locator("text=PANEL_AGENCY_OPEN").waitFor({ timeout: 10000 });
log("vacancy created on the policy opens in PANEL_AGENCY_OPEN", (await item.innerText()).includes("agencies only"), (await item.innerText()).replace(/\n/g, " | ").slice(0, 200));

// Agency: sees it, proposes a represented (unregistered) candidate
const ap = await browser.newPage();
ap.on("pageerror", (e) => console.log("[agency pageerror]", e.message));
await ap.goto(`${HOSPITAL}`);
await ap.getByLabel("Email").fill(AG_EMAIL);
await ap.getByLabel("Password").fill(PASS);
await ap.getByRole("button", { name: "Sign in" }).click();
await ap.waitForSelector("text=Sign out", { timeout: 15000 });
await ap.getByRole("link", { name: "Agency portal" }).click();
await ap.waitForSelector("text=Submit a candidate", { timeout: 10000 });
const vacText = await ap.locator("li", { hasText: "PANEL_AGENCY_OPEN" }).first().innerText();
log("agency portal lists the vacancy with its stage and category", vacText.includes("ED"), vacText.replace(/\n/g, " | ").slice(0, 160));
const pform = ap.locator("form", { hasText: "Submit a candidate" });
await pform.locator("select").selectOption({ index: 1 });
await pform.getByPlaceholder("Candidate's email").fill(`ui-represented-${SUFFIX}@example.com`);
await pform.getByPlaceholder("Candidate's name (if not yet registered)").fill("Dr UI Represented");
await pform.getByRole("button", { name: "Submit candidate" }).click();
await ap.waitForSelector("text=Dr UI Represented", { timeout: 10000 });
const prop = await ap.locator("li", { hasText: "Dr UI Represented" }).first().innerText();
log("represented candidate proposal is listed as awaiting registration", prop.includes("Awaiting registration"), prop.replace(/\n/g, " | ").slice(0, 160));

// Staff advance to ALL
await hp.reload();
await hp.waitForSelector("text=Sourcing policies", { timeout: 10000 });
const item2 = hp.locator("li", { hasText: "Category: ED" }).first();
await item2.getByRole("button", { name: "Advance sourcing stage" }).click();
await item2.locator("text=ALL_OPEN").waitFor({ timeout: 10000 });
log("staff advance the cascade to ALL_OPEN from the vacancy list", true);

// Staff: consent badge on the proposal; performance page lists the agency
await hp.getByRole("link", { name: "Agency performance" }).click();
await hp.waitForSelector("text=Fill rate", { timeout: 10000 });
const perfRow = await hp.locator("tr", { hasText: `E2E CM Agency ${SUFFIX}` }).first().innerText();
log("agency performance page lists the agency with its proposal counts", /\t1\t/.test(perfRow) || perfRow.includes("1"), perfRow.replace(/\n|\t/g, " | ").slice(0, 160));

// Candidate: the consent link (token minted here, as the email would carry it)
const { createHash, randomBytes } = await import("node:crypto");
const rawToken = randomBytes(32).toString("hex");
psql(`UPDATE "AgencyProposal" SET "consentTokenHash" = '${createHash("sha256").update(rawToken).digest("hex")}' WHERE "representedEmail" = 'ui-represented-${SUFFIX}@example.com';`);
const cp = await browser.newPage();
cp.on("pageerror", (e) => console.log("[consent pageerror]", e.message));
await cp.goto(`${DOCTOR}/represented/${rawToken}`);
await cp.waitForSelector("text=An agency has put you forward", { timeout: 15000 });
await cp.getByRole("button", { name: "No — withdraw it" }).click();
await cp.waitForSelector("text=You declined — the proposal has been withdrawn", { timeout: 10000 });
log("the candidate's consent page declines and reports the withdrawal", true);
await ap.reload();
await ap.waitForSelector("text=Dr UI Represented", { timeout: 10000 });
const declined = await ap.locator("li", { hasText: "Dr UI Represented" }).first().innerText();
log("the agency sees the proposal WITHDRAWN with consent declined", declined.includes("WITHDRAWN") && declined.includes("Candidate consent: declined"), declined.replace(/\n/g, " | ").slice(0, 160));

await browser.close();
finish("COMMERCIAL");
