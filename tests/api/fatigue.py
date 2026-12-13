"""Fatigue Rule suite. See tests/api/lib.py for conventions."""
from lib import *  # noqa: F401,F403
NOW = NOW.replace(minute=0, second=0, microsecond=0)

doc_email = f"fr-doc-{SUFFIX}@example.com"
doc = register(doc_email, f"Dr FR {SUFFIX}")
pid = doc["user"]["practitionerId"]
h = auth(doc_email)
org = psql(f"INSERT INTO \"Organisation\" (id, type, name, status, \"createdAt\") VALUES (gen_random_uuid()::text, 'HOSPITAL', 'FR Hospital {SUFFIX}', 'ACTIVE', now()) RETURNING id;")
fac = psql(f"INSERT INTO \"Facility\" (id, \"organisationId\", code, name) VALUES (gen_random_uuid()::text, '{org}', 'FR-{SUFFIX}', 'FR Facility {SUFFIX}') RETURNING id;")
admin = register(f"fr-admin-{SUFFIX}@example.com", "FR Admin")
psql(f"INSERT INTO \"OrganisationMembership\" (id, \"userId\", \"organisationId\", role, status, \"createdAt\") VALUES (gen_random_uuid()::text, '{admin['user']['id']}', '{org}', 'PLATFORM_SECURITY_ADMIN', 'ACTIVE', now());")
ah = auth(f"fr-admin-{SUFFIX}@example.com")
accept_invite(requests.post(f"{BASE}/v1/organisations/{org}/members", headers=ah, json={"email": f"fr-scope-{SUFFIX}@example.com", "displayName": "Scope", "role": "SCOPE_APPROVER"}))
scope_h = auth(f"fr-scope-{SUFFIX}@example.com")

# --- strict parameters -----------------------------------------------------------
r = requests.post(f"{BASE}/v1/fatigue-rules", headers=scope_h, json={"code": f"BAD_{SUFFIX}", "parametersJson": {"maxConsecutivHours": 12}})
check("a mistyped parameter key is rejected (400), not stored and ignored", r.status_code == 400, r.status_code)
r = requests.post(f"{BASE}/v1/fatigue-rules", headers=scope_h, json={"code": f"RULE_{SUFFIX}", "parametersJson": {"minInterShiftBreakHours": 10, "maxConsecutiveHours": 12, "maxRollingHours": {"days": 7, "hours": 48}}})
check("a rule with all three limits is accepted", r.status_code == 201, r.text)
requests.post(f"{BASE}/v1/fatigue-rules/{r.json()['id']}/publish", headers=scope_h).raise_for_status()

rt = requests.post(f"{BASE}/v1/organisations/{org}/role-templates", headers=scope_h, json={"code": f"FR_ROLE_{SUFFIX}", "name": f"FR Role {SUFFIX}"}).json()["id"]
rs = requests.post(f"{BASE}/v1/organisations/{org}/role-templates/{rt}/requirement-sets", headers=scope_h, json={"requirements": [{"code": "FATIGUE", "type": "FATIGUE", "hard": True, "evaluator": "fatigueCheck", "parameters": {"ruleCode": f"RULE_{SUFFIX}"}}]}).json()["id"]
requests.post(f"{BASE}/v1/organisations/{org}/role-templates/{rt}/requirement-sets/{rs}/publish", headers=scope_h).raise_for_status()

S = NOW + timedelta(days=10)          # proposed 10h shift
E = S + timedelta(hours=10)


def evaluate():
    r = requests.post(f"{BASE}/v1/eligibility/evaluate", headers=h, json={"practitionerId": pid, "requirementSetId": rs, "window": {"startAt": iso(S), "endAt": iso(E)}})
    r.raise_for_status()
    res = next(x for x in r.json()["results"] if x["type"] == "FATIGUE")
    return r.json()["status"], res["status"], res["explanation"]


def episode(start, end, source="PLATFORM_BOOKING"):
    return psql(f"INSERT INTO \"WorkEpisode\" (id, \"practitionerId\", \"facilityId\", \"startAt\", \"endAt\", source, \"assuranceLevel\", \"createdAt\") VALUES (gen_random_uuid()::text, '{pid}', '{fac}', '{iso(start)}', '{iso(end)}', '{source}', 'HIGH', now()) RETURNING id;")


def clear():
    psql(f"DELETE FROM \"WorkEpisode\" WHERE \"practitionerId\" = '{pid}';")


overall, st, ex = evaluate()
check("no episodes -> PASS, explanation names the limits applied", overall == "ELIGIBLE" and st == "PASS" and "10h minimum break" in ex and "12h maximum consecutive" in ex and "48h per 7 days" in ex, ex)

# inter-shift break: a booked shift ending 6h before S (rule needs 10h)
episode(S - timedelta(hours=14), S - timedelta(hours=6)); overall, st, ex = evaluate()
check("booked shift ending 6h before -> FAIL on minimum break, with the gap stated", overall == "INELIGIBLE" and st == "FAIL" and "only 6h break" in ex and "requires 10h" in ex, ex)
clear()

# consecutive: an 8h booked shift ending exactly when this one starts -> 18h stretch > 12h
episode(S - timedelta(hours=8), S); overall, st, ex = evaluate()
check("abutting 8h shift + 10h shift -> FAIL on 18h continuous stretch", st == "FAIL" and "18h continuous" in ex and "12h maximum" in ex, ex)
clear()

# rolling: 40h booked in the preceding 6 days (well separated) + 10h shift = 50h > 48h in 7 days
for d in (6, 5, 4, 3):
    episode(S - timedelta(days=d), S - timedelta(days=d) + timedelta(hours=10))
overall, st, ex = evaluate()
check("40h booked in prior 6 days + 10h shift -> FAIL on 50h rolling 7-day total", st == "FAIL" and "50h in the 7-day window" in ex and "48h maximum" in ex, ex)
clear()

# same hours but spread so no 7-day window exceeds 48h -> PASS (3 shifts = 30h + 10h = 40h)
for d in (6, 4, 2):
    episode(S - timedelta(days=d), S - timedelta(days=d) + timedelta(hours=10))
overall, st, ex = evaluate()
check("30h booked + 10h shift = 40h in 7 days -> PASS", st == "PASS", ex)
clear()

# self-declared: the same break breach, but only via a SELF_DECLARED episode -> UNKNOWN not FAIL
episode(S - timedelta(hours=14), S - timedelta(hours=6), source="SELF_DECLARED"); overall, st, ex = evaluate()
check("self-declared episode breaching the break rule -> UNKNOWN / INDETERMINATE, never FAIL", overall == "INDETERMINATE" and st == "UNKNOWN" and "self-declared" in ex.lower() and "only 6h break" in ex, ex)

# ...and a self-declared episode that breaches nothing leaves PASS intact
clear(); episode(S - timedelta(days=3), S - timedelta(days=3) + timedelta(hours=8), source="SELF_DECLARED"); overall, st, ex = evaluate()
check("self-declared episode within limits -> still PASS, counted in the explanation", st == "PASS" and "1 self-declared" in ex, ex)
clear()

# a rule with no limits still catches direct overlap
r = requests.post(f"{BASE}/v1/fatigue-rules", headers=scope_h, json={"code": f"BARE_{SUFFIX}", "parametersJson": {}}); requests.post(f"{BASE}/v1/fatigue-rules/{r.json()['id']}/publish", headers=scope_h).raise_for_status()
rs2 = requests.post(f"{BASE}/v1/organisations/{org}/role-templates/{rt}/requirement-sets", headers=scope_h, json={"requirements": [{"code": "FATIGUE", "type": "FATIGUE", "hard": True, "evaluator": "fatigueCheck", "parameters": {"ruleCode": f"BARE_{SUFFIX}"}}]}).json()["id"]
requests.post(f"{BASE}/v1/organisations/{org}/role-templates/{rt}/requirement-sets/{rs2}/publish", headers=scope_h).raise_for_status()
episode(S + timedelta(hours=2), S + timedelta(hours=4))
r = requests.post(f"{BASE}/v1/eligibility/evaluate", headers=h, json={"practitionerId": pid, "requirementSetId": rs2, "window": {"startAt": iso(S), "endAt": iso(E)}}).json()
check("a rule with no limits still FAILs a direct overlap", r["status"] == "INELIGIBLE" and "overlaps a booked shift" in r["results"][0]["explanation"], r["results"][0]["explanation"])
clear()

# dependent role readiness on the credential detail
defs = requests.get(f"{BASE}/v1/passport/credential-definitions", headers=h).json()
cred = requests.post(f"{BASE}/v1/passport/credentials", headers=h, json={"definitionCode": "TRAINING_ALS"}).json()
rt2 = requests.post(f"{BASE}/v1/organisations/{org}/role-templates", headers=scope_h, json={"code": f"FR_ALS_{SUFFIX}", "name": f"FR ALS Role {SUFFIX}"}).json()["id"]
rs3 = requests.post(f"{BASE}/v1/organisations/{org}/role-templates/{rt2}/requirement-sets", headers=scope_h, json={"requirements": [{"code": "ALS", "type": "TRAINING", "hard": True, "evaluator": "credentialCurrent", "parameters": {"definitionCode": "TRAINING_ALS"}}]}).json()["id"]
requests.post(f"{BASE}/v1/organisations/{org}/role-templates/{rt2}/requirement-sets/{rs3}/publish", headers=scope_h).raise_for_status()
d = requests.get(f"{BASE}/v1/passport/credentials/{cred['id']}", headers=h).json()
rr = d.get("dependentRoleReadiness")
check("credential detail lists the published role that requires this credential", isinstance(rr, list) and any(x["roleTemplate"]["name"] == f"FR ALS Role {SUFFIX}" for x in rr), rr)
check("...with the evaluator's own verdict (UNKNOWN: declared, not verified) and explanation", any(x["status"] == "UNKNOWN" and x["explanation"] for x in (rr or [])), rr)

print()
done("FATIGUE RULE")
print(f"SCOPE_EMAIL=fr-scope-{SUFFIX}@example.com\nDOC_EMAIL={doc_email}\nSUFFIX={SUFFIX}\nCRED_ID={cred['id']}")
