"""Preferences/Vacancy Api suite. See tests/api/lib.py for conventions."""
from lib import *  # noqa: F401,F403

doc_email = f"pv-doc-{SUFFIX}@example.com"
doc = register(doc_email, f"Dr PV {SUFFIX}")
h = auth(doc_email)
other_h = auth(register(f"pv-other-{SUFFIX}@example.com", "Other")["user"]["email"])

# --- org + staff fixtures ----------------------------------------------------
org = psql(f"INSERT INTO \"Organisation\" (id, type, name, status, \"createdAt\") VALUES (gen_random_uuid()::text, 'HOSPITAL', 'PV Hospital {SUFFIX}', 'ACTIVE', now()) RETURNING id;")
fac = psql(f"INSERT INTO \"Facility\" (id, \"organisationId\", code, name) VALUES (gen_random_uuid()::text, '{org}', 'PV-{SUFFIX}', 'PV Facility {SUFFIX}') RETURNING id;")
admin = register(f"pv-admin-{SUFFIX}@example.com", "PV Admin")
psql(f"INSERT INTO \"OrganisationMembership\" (id, \"userId\", \"organisationId\", role, status, \"createdAt\") VALUES (gen_random_uuid()::text, '{admin['user']['id']}', '{org}', 'PLATFORM_SECURITY_ADMIN', 'ACTIVE', now());")
ah = auth(f"pv-admin-{SUFFIX}@example.com")
for role in ("SCOPE_APPROVER", "MEDICAL_WORKFORCE"):
    accept_invite(requests.post(f"{BASE}/v1/organisations/{org}/members", headers=ah, json={"email": f"pv-{role.lower()}-{SUFFIX}@example.com", "displayName": role, "role": role}))
scope_h = auth(f"pv-scope_approver-{SUFFIX}@example.com")
staff_h = auth(f"pv-medical_workforce-{SUFFIX}@example.com")

# Role A: published requirement set with one hard AVAILABILITY requirement.
rt_a = requests.post(f"{BASE}/v1/organisations/{org}/role-templates", headers=scope_h, json={"code": f"PV_A_{SUFFIX}", "name": f"PV Role A {SUFFIX}"}).json()["id"]
rs = requests.post(f"{BASE}/v1/organisations/{org}/role-templates/{rt_a}/requirement-sets", headers=scope_h, json={
    "requirements": [{"code": "AVAIL", "type": "AVAILABILITY", "hard": True, "evaluator": "availableForWindow", "parameters": {}}]}).json()["id"]
requests.post(f"{BASE}/v1/organisations/{org}/role-templates/{rt_a}/requirement-sets/{rs}/publish", headers=scope_h).raise_for_status()
psql(f"UPDATE \"RoleTemplate\" SET \"defaultRequirementSetId\" = '{rs}' WHERE id = '{rt_a}' AND \"defaultRequirementSetId\" IS NULL;")
# Role B: no requirement set at all.
rt_b = psql(f"INSERT INTO \"RoleTemplate\" (id, \"ownerOrgId\", code, name) VALUES (gen_random_uuid()::text, '{org}', 'PV_B_{SUFFIX}', 'PV Role B {SUFFIX}') RETURNING id;")

START, END = NOW + timedelta(days=10), NOW + timedelta(days=10, hours=8)


def vacancy(rt, status="SOURCING"):
    return psql(f"INSERT INTO \"Vacancy\" (id, \"organisationId\", \"facilityId\", \"roleTemplateId\", \"startAt\", \"endAt\", status) VALUES (gen_random_uuid()::text, '{org}', '{fac}', '{rt}', '{iso(START)}', '{iso(END)}', '{status}') RETURNING id;")


vac_a, vac_b, vac_draft = vacancy(rt_a), vacancy(rt_b), vacancy(rt_a, "DRAFT")

# --- preferences -------------------------------------------------------------
r = requests.post(f"{BASE}/v1/practitioners/me/preferences", headers=h, json={"dimension": "RATE", "value": {"minHourlyRate": 180}})
check("create a RATE preference", r.status_code == 201 and r.json()["value"]["minHourlyRate"] == 180, r.text)
rate_id = r.json()["id"]
r = requests.post(f"{BASE}/v1/practitioners/me/preferences", headers=h, json={"dimension": "DELIVERY_MODE", "value": {"mode": "HYBRID"}})
check("new DELIVERY_MODE dimension (migration) is accepted", r.status_code == 201, r.text)
r = requests.post(f"{BASE}/v1/practitioners/me/preferences", headers=h, json={"dimension": "BOGUS", "value": {}})
check("unknown dimension is rejected", r.status_code == 400, r.status_code)
r = requests.get(f"{BASE}/v1/practitioners/me/preferences", headers=h)
check("list returns both active preferences", r.status_code == 200 and {p["dimension"] for p in r.json()} == {"RATE", "DELIVERY_MODE"}, r.text)
r = requests.get(f"{BASE}/v1/practitioners/me/preferences", headers=other_h)
check("another practitioner sees none of them (rate floor stays confidential)", r.json() == [], r.text)
r = requests.get(f"{BASE}/v1/practitioners/me/preferences", headers=staff_h)
check("a staff-only account gets 403", r.status_code == 403, r.status_code)
r = requests.delete(f"{BASE}/v1/practitioners/me/preferences/{rate_id}", headers=other_h)
check("another practitioner cannot end my preference", r.status_code == 404, r.status_code)
r = requests.delete(f"{BASE}/v1/practitioners/me/preferences/{rate_id}", headers=h)
check("ending a preference returns 204", r.status_code == 204, r.status_code)
r = requests.get(f"{BASE}/v1/practitioners/me/preferences", headers=h)
check("ended preference no longer listed", {p["dimension"] for p in r.json()} == {"DELIVERY_MODE"}, r.text)
check("…but its row is kept with effectiveTo set (history, not deletion)",
      psql(f"SELECT \"effectiveTo\" IS NOT NULL FROM \"PractitionerPreference\" WHERE id = '{rate_id}'") == "t")

# --- vacancies: eligibility before any availability block ----------------------
r = requests.get(f"{BASE}/v1/practitioners/me/vacancies", headers=h)
by_id = {v["id"]: v for v in r.json()}
check("assessed vacancy list excludes the DRAFT vacancy", r.status_code == 200 and vac_draft not in by_id and vac_a in by_id and vac_b in by_id, list(by_id))
check("vacancy A (availability req, no block) is ELIGIBLE", by_id[vac_a]["eligibility"]["status"] == "ELIGIBLE", by_id[vac_a]["eligibility"])
check("vacancy B (no published requirement set) is INDETERMINATE — never a default pass", by_id[vac_b]["eligibility"]["status"] == "INDETERMINATE", by_id[vac_b]["eligibility"])

r = requests.get(f"{BASE}/v1/vacancies/{vac_b}", headers=h)
check("detail of B explains why it is INDETERMINATE", r.status_code == 200 and "no published requirement set" in (r.json()["eligibility"]["explanation"] or ""), r.json()["eligibility"])
r = requests.get(f"{BASE}/v1/vacancies/{vac_draft}", headers=h)
check("a non-open vacancy 404s for a doctor", r.status_code == 404, r.status_code)
r = requests.get(f"{BASE}/v1/vacancies/{vac_a}", headers=staff_h)
check("staff-only account gets 403 on doctor detail", r.status_code == 403, r.status_code)

# --- availability: the one preference that changes an outcome -------------------
r = requests.post(f"{BASE}/v1/practitioners/me/availability", headers=h, json={"startAt": iso(END), "endAt": iso(START), "status": "UNAVAILABLE"})
check("availability with endAt <= startAt is rejected", r.status_code == 400, r.status_code)
r = requests.post(f"{BASE}/v1/practitioners/me/availability", headers=h, json={"startAt": iso(START + timedelta(hours=2)), "endAt": iso(START + timedelta(hours=4)), "status": "UNAVAILABLE"})
check("create an UNAVAILABLE block overlapping vacancy A", r.status_code == 201, r.text)
block_id = r.json()["id"]
r = requests.get(f"{BASE}/v1/vacancies/{vac_a}", headers=h)
d = r.json()
avail = next(x for x in d["eligibility"]["results"] if x["type"] == "AVAILABILITY")
check("vacancy A now INELIGIBLE with the AVAILABILITY requirement FAILing", d["eligibility"]["status"] == "INELIGIBLE" and avail["status"] == "FAIL", d["eligibility"])
check("the per-requirement explanation names the declared unavailability", "unavailable" in avail["explanation"].lower(), avail["explanation"])
check("eligibility dry-run persisted no EligibilityAssessment", psql(f"SELECT count(*) FROM \"EligibilityAssessment\" WHERE \"vacancyId\" = '{vac_a}'") == "0")
requests.delete(f"{BASE}/v1/practitioners/me/availability/{block_id}", headers=h).raise_for_status()
r = requests.get(f"{BASE}/v1/vacancies/{vac_a}", headers=h)
check("removing the block restores ELIGIBLE", r.json()["eligibility"]["status"] == "ELIGIBLE", r.json()["eligibility"]["status"])

# --- apply ---------------------------------------------------------------------
check("candidateStatus is null before applying", r.json()["candidateStatus"] is None)
requests.post(f"{BASE}/v1/vacancies/{vac_a}/apply", headers=h).raise_for_status()
r = requests.get(f"{BASE}/v1/vacancies/{vac_a}", headers=h)
check("after applying, detail reports candidateStatus APPLIED", r.json()["candidateStatus"] == "APPLIED", r.json()["candidateStatus"])

print()
done("PREFERENCES/VACANCY API")
print(f"DOC_EMAIL={doc_email}\nSUFFIX={SUFFIX}\nVAC_A={vac_a}\nVAC_B={vac_b}")
