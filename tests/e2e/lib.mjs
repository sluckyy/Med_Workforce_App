// Shared helpers for the browser suites. Each suite provisions its own
// fixtures through the API (and psql where only the database can), drives
// the real web apps in Chromium, and reports with log()/finish().
//
// Configuration by environment, defaults matching docker-compose and CI:
//   API_URL http://localhost:8000   DOCTOR_URL http://localhost:5173   HOSPITAL_URL http://localhost:5174
//   PW_CHROMIUM  optional path to a Chromium binary (otherwise Playwright's own)
//   PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE for psql
import { chromium } from "playwright";
import { spawnSync } from "node:child_process";

export const API = (process.env.API_URL ?? "http://localhost:8000").replace(/\/+$/, "");
export const DOCTOR = (process.env.DOCTOR_URL ?? "http://localhost:5173").replace(/\/+$/, "");
export const HOSPITAL = (process.env.HOSPITAL_URL ?? "http://localhost:5174").replace(/\/+$/, "");
export const PASS = "correct-horse-battery";
export const SUFFIX = Date.now() % 10_000_000_000;
const XFF = `10.${Math.floor(SUFFIX / 250) % 250}.${SUFFIX % 250}.${Math.floor(SUFFIX / 7) % 250}`;

let failures = 0;
export function log(label, ok, extra = "") {
  console.log(`[${ok ? "OK" : "FAIL"}] ${label} ${extra}`);
  if (!ok) failures++;
}
export function finish(name) {
  console.log();
  if (failures) {
    console.log(`${failures} check(s) FAILED`);
    process.exit(1);
  }
  console.log(`ALL ${name} BROWSER CHECKS PASSED`);
}

export function launch() {
  return chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
}

export async function api(path, { method = "GET", body, token } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      // Only with a body: Fastify rejects an empty body sent as JSON.
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      "X-Forwarded-For": XFF,
      "X-Requested-With": "fetch",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON body
  }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
  return json;
}

export async function register(email, displayName) {
  return api("/v1/auth/register", { method: "POST", body: { email, password: PASS, displayName, sessionTransport: "body" } });
}
export async function login(email) {
  const r = await api("/v1/auth/login", { method: "POST", body: { email, password: PASS, sessionTransport: "body" } });
  return r.accessToken;
}

export function psql(sql) {
  const env = {
    PGHOST: process.env.PGHOST ?? "localhost",
    PGPORT: process.env.PGPORT ?? "5432",
    PGUSER: process.env.PGUSER ?? "postgres",
    PGPASSWORD: process.env.PGPASSWORD ?? "devpassword",
    PGDATABASE: process.env.PGDATABASE ?? "med_workforce",
    PATH: process.env.PATH,
  };
  const r = spawnSync("psql", ["-tAc", sql], { env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`psql failed: ${r.stderr}`);
  const lines = r.stdout.trim().split("\n").filter((l) => l && !/^(INSERT |UPDATE|DELETE)/.test(l));
  return lines.length ? lines[lines.length - 1].trim() : "";
}

export function makeOrg(name, type = "HOSPITAL") {
  return psql(`INSERT INTO "Organisation" (id, type, name, status, "createdAt") VALUES (gen_random_uuid()::text, '${type}', '${name}', 'ACTIVE', now()) RETURNING id;`);
}
export function makeFacility(org, code, name) {
  return psql(`INSERT INTO "Facility" (id, "organisationId", code, name) VALUES (gen_random_uuid()::text, '${org}', '${code}', '${name}') RETURNING id;`);
}
export async function makeAdmin(email, org) {
  const user = await register(email, "Admin");
  psql(`INSERT INTO "OrganisationMembership" (id, "userId", "organisationId", role, status, "createdAt") VALUES (gen_random_uuid()::text, '${user.user.id}', '${org}', 'PLATFORM_SECURITY_ADMIN', 'ACTIVE', now());`);
  return user.accessToken;
}
// Provisions a staff member (invite link, accepted with PASS) and returns their access token.
export async function inviteStaff(adminToken, org, email, role, displayName = role) {
  const r = await api(`/v1/organisations/${org}/members`, { method: "POST", token: adminToken, body: { email, displayName, role } });
  if (r.inviteToken) await api("/v1/auth/invite/accept", { method: "POST", body: { token: r.inviteToken, password: PASS } });
  return login(email);
}
// A role template with one published requirement; sets it as the default set.
export async function publishedRoleTemplate(scopeToken, org, code, name, requirement, extra = {}) {
  const rt = await api(`/v1/organisations/${org}/role-templates`, { method: "POST", token: scopeToken, body: { code, name, ...extra } });
  const rs = await api(`/v1/organisations/${org}/role-templates/${rt.id}/requirement-sets`, { method: "POST", token: scopeToken, body: { requirements: [requirement] } });
  await api(`/v1/organisations/${org}/role-templates/${rt.id}/requirement-sets/${rs.id}/publish`, { method: "POST", token: scopeToken });
  psql(`UPDATE "RoleTemplate" SET "defaultRequirementSetId" = '${rs.id}' WHERE id = '${rt.id}' AND "defaultRequirementSetId" IS NULL;`);
  return rt;
}
