import { launch, log, finish, api, register, login, psql, makeOrg, makeFacility, makeAdmin, inviteStaff, publishedRoleTemplate, API, DOCTOR, HOSPITAL, PASS, SUFFIX } from "./lib.mjs";

// ---- fixtures: an org with a scope approver, a doctor holding an ALS credential, a role requiring it ----
const org = makeOrg(`E2E FR Hospital ${SUFFIX}`);
makeFacility(org, `E2E-FR-${SUFFIX}`, `E2E FR Facility ${SUFFIX}`);
const admin = await makeAdmin(`e2e-fr-admin-${SUFFIX}@example.com`, org);
const SCOPE_EMAIL = `e2e-fr-scope-${SUFFIX}@example.com`;
const scope = await inviteStaff(admin, org, SCOPE_EMAIL, "SCOPE_APPROVER");
const DOC_EMAIL = `e2e-fr-doc-${SUFFIX}@example.com`;
const doc = await register(DOC_EMAIL, `Dr E2E FR ${SUFFIX}`);
const cred = await api("/v1/passport/credentials", { method: "POST", token: doc.accessToken, body: { definitionCode: "TRAINING_ALS" } });
const CRED_ID = cred.id;
await publishedRoleTemplate(scope, org, `FR_ALS_${SUFFIX}`, `FR ALS Role ${SUFFIX}`, { code: "ALS", type: "TRAINING", hard: true, evaluator: "credentialCurrent", parameters: { definitionCode: "TRAINING_ALS" } });
const browser = await launch();

// Hospital: structured rule authoring
const hp = await browser.newPage();
hp.on("pageerror", (e) => console.log("[hospital pageerror]", e.message));
await hp.goto(`${HOSPITAL}`);
await hp.getByLabel("Email").fill(SCOPE_EMAIL);
await hp.getByLabel("Password").fill(PASS);
await hp.getByRole("button", { name: "Sign in" }).click();
await hp.waitForSelector("text=Sign out", { timeout: 15000 });
await hp.getByRole("link", { name: "Fatigue & Safety" }).click();
await hp.waitForSelector("text=Create a fatigue rule", { timeout: 10000 });
log("rule form uses structured limits, not a raw JSON box", (await hp.locator("textarea").count()) === 0 && (await hp.getByPlaceholder("Maximum consecutive hours").count()) === 1);
const code = `UI_RULE_${SUFFIX}`;
await hp.getByPlaceholder(/^Code/).fill(code);
await hp.getByPlaceholder("Minimum break between shifts (hours)").fill("10");
await hp.getByPlaceholder("Maximum consecutive hours").fill("12");
await hp.getByPlaceholder("Maximum rolling hours").fill("48");
await hp.getByLabel("Rolling window days").selectOption("7");
await hp.getByRole("button", { name: "Create rule" }).click();
await hp.waitForSelector(`text=${code}`, { timeout: 10000 });
const row = await hp.locator("li", { hasText: code }).innerText();
log("created rule lists its limits readably", row.includes("10h minimum break") && row.includes("12h max consecutive") && row.includes("48h per 7 days"), row.replace(/\n/g, " | "));

// Doctor: dependent role readiness on the credential
const dp = await browser.newPage();
dp.on("pageerror", (e) => console.log("[doctor pageerror]", e.message));
await dp.goto(`${DOCTOR}`);
await dp.getByLabel("Email").fill(DOC_EMAIL);
await dp.getByLabel("Password").fill(PASS);
await dp.getByRole("button", { name: "Sign in" }).click();
await dp.waitForSelector("text=Sign out", { timeout: 15000 });
await dp.goto(`${DOCTOR}/passport/credential/${CRED_ID}`);
await dp.waitForSelector("text=Dependent role readiness", { timeout: 10000 });
const section = await dp.locator("h3", { hasText: "Dependent role readiness" }).locator("xpath=following-sibling::*").allInnerTexts();
const text = section.join(" | ");
log("stale 'engine hasn't been built' note is gone", !text.includes("hasn't been built"));
log("readiness lists the role requiring this credential with the evaluator verdict", text.includes(`FR ALS Role ${SUFFIX}`) && text.includes("UNKNOWN"), text.slice(0, 240));

await browser.close();
finish("FATIGUE RULES");
