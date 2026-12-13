"""Recurrence suite. See tests/api/lib.py for conventions."""
from lib import *  # noqa: F401,F403

doc_email = f"rc-doc-{SUFFIX}@example.com"
doc = register(doc_email, f"Dr RC {SUFFIX}")
h = auth(doc_email)
other_h = auth(register(f"rc-other-{SUFFIX}@example.com", "Other")["user"]["email"])

# --- org + staff fixtures ----------------------------------------------------
org = psql(f"INSERT INTO \"Organisation\" (id, type, name, status, \"createdAt\") VALUES (gen_random_uuid()::text, 'HOSPITAL', 'RC Hospital {SUFFIX}', 'ACTIVE', now()) RETURNING id;")
fac = psql(f"INSERT INTO \"Facility\" (id, \"organisationId\", code, name) VALUES (gen_random_uuid()::text, '{org}', 'RC-{SUFFIX}', 'RC Facility {SUFFIX}') RETURNING id;")
admin = register(f"rc-admin-{SUFFIX}@example.com", "RC Admin")
psql(f"INSERT INTO \"OrganisationMembership\" (id, \"userId\", \"organisationId\", role, status, \"createdAt\") VALUES (gen_random_uuid()::text, '{admin['user']['id']}', '{org}', 'PLATFORM_SECURITY_ADMIN', 'ACTIVE', now());")
ah = auth(f"rc-admin-{SUFFIX}@example.com")
for role in ("SCOPE_APPROVER", "MEDICAL_WORKFORCE"):
    accept_invite(requests.post(f"{BASE}/v1/organisations/{org}/members", headers=ah, json={"email": f"rc-{role.lower()}-{SUFFIX}@example.com", "displayName": role, "role": role}))
scope_h = auth(f"rc-scope_approver-{SUFFIX}@example.com")
staff_h = auth(f"rc-medical_workforce-{SUFFIX}@example.com")

# Role A: published requirement set with one hard AVAILABILITY requirement.
rt_a = requests.post(f"{BASE}/v1/organisations/{org}/role-templates", headers=scope_h, json={"code": f"RC_A_{SUFFIX}", "name": f"RC Role A {SUFFIX}"}).json()["id"]
rs = requests.post(f"{BASE}/v1/organisations/{org}/role-templates/{rt_a}/requirement-sets", headers=scope_h, json={
    "requirements": [{"code": "AVAIL", "type": "AVAILABILITY", "hard": True, "evaluator": "availableForWindow", "parameters": {}}]}).json()["id"]
requests.post(f"{BASE}/v1/organisations/{org}/role-templates/{rt_a}/requirement-sets/{rs}/publish", headers=scope_h).raise_for_status()
psql(f"UPDATE \"RoleTemplate\" SET \"defaultRequirementSetId\" = '{rs}' WHERE id = '{rt_a}' AND \"defaultRequirementSetId\" IS NULL;")

# ---------------------------------------------------------------------------
# Recurrence. All times below are Australia/Adelaide wall clock; the anchor
# is a Tuesday in January (ACDT, UTC+10:30) and the pattern is checked
# through April (ACST, UTC+9:30) to prove the wall-clock time is kept.
# ---------------------------------------------------------------------------
from datetime import datetime as DT
import json as J
ADL_DST = timedelta(hours=10, minutes=30)   # ACDT
ADL_STD = timedelta(hours=9, minutes=30)    # ACST (after first Sunday of April)
def adl(y, m, d, hh, mm=0, dst=True):
    return DT(y, m, d, hh, mm, tzinfo=timezone(ADL_DST if dst else ADL_STD)).astimezone(timezone.utc).replace(tzinfo=None)

# Tue 5 Jan 2027 18:00 – Wed 6 Jan 02:00 Adelaide, every Tuesday and Thursday until 30 June 2027.
anchor_s, anchor_e = adl(2027, 1, 5, 18), adl(2027, 1, 6, 2)
r = requests.post(f"{BASE}/v1/practitioners/me/availability", headers=h, json={"startAt": iso(anchor_s), "endAt": iso(anchor_e), "status": "UNAVAILABLE",
    "recurrence": {"frequency": "WEEKLY", "byWeekday": ["TU", "TH"], "until": "2027-06-30", "timeZone": "Australia/Adelaide"}})
check("weekly Tue/Thu recurring UNAVAILABLE block is accepted with a description", r.status_code == 201 and r.json().get("recurrenceDescription") == "Repeats every week on Tue, Thu until 30 June 2027 (Australia/Adelaide)", r.json().get("recurrenceDescription"))
blk = r.json()
r = requests.post(f"{BASE}/v1/practitioners/me/availability", headers=h, json={"startAt": iso(anchor_s), "endAt": iso(anchor_e), "status": "UNAVAILABLE", "recurrence": {"frequency": "WEEKLY", "byWeekday": ["TUE"]}})
check("a misspelt weekday is a 400, not a stored rule that never fires", r.status_code == 400, r.status_code)
r = requests.post(f"{BASE}/v1/practitioners/me/availability", headers=h, json={"startAt": iso(anchor_s), "endAt": iso(anchor_e), "status": "UNAVAILABLE", "recurrence": {"frequency": "WEEKLY", "byWeekday": ["TU"], "timeZone": "Mars/Olympus"}})
check("an unknown time zone is a 400", r.status_code == 400, r.status_code)
r = requests.post(f"{BASE}/v1/practitioners/me/availability", headers=h, json={"startAt": iso(anchor_s), "endAt": iso(anchor_e), "status": "UNAVAILABLE", "recurrence": {"frequency": "WEEKLY", "byWeekday": ["TU"], "extra": 1}})
check("an unknown recurrence key is a 400 (strict)", r.status_code == 400, r.status_code)

# occurrences in the fortnight after the anchor: Thu 7, Tue 12, Thu 14 Jan (+ the anchor)
r = requests.get(f"{BASE}/v1/practitioners/me/availability/occurrences", headers=h, params={"from": iso(adl(2027,1,4,0)), "to": iso(adl(2027,1,16,0))})
occ = [o for o in r.json()["occurrences"] if o["status"] == "UNAVAILABLE"]
starts = [o["startAt"] for o in occ]
expect = [iso(x).replace("Z", ".000Z") for x in (adl(2027,1,5,18), adl(2027,1,7,18), adl(2027,1,12,18), adl(2027,1,14,18))]
check("fortnight expansion: anchor Tue, then Thu, Tue, Thu at 18:00 Adelaide", starts == expect, starts)
check("anchor is flagged explicit, the rest recurring", [o["recurring"] for o in occ] == [False, True, True, True])
check("each occurrence keeps the 8h duration", all((DT.fromisoformat(o["endAt"].replace("Z","+00:00")) - DT.fromisoformat(o["startAt"].replace("Z","+00:00"))) == timedelta(hours=8) for o in occ))

# DST: Thursday 8 April 2027 is after the change (4 Apr) — 18:00 ACST = 08:30Z, not 07:30Z
r = requests.get(f"{BASE}/v1/practitioners/me/availability/occurrences", headers=h, params={"from": iso(adl(2027,4,5,0,dst=False)), "to": iso(adl(2027,4,10,0,dst=False))})
starts = [o["startAt"] for o in r.json()["occurrences"]]
check("after DST ends the occurrence stays at 18:00 local (08:30Z), not drifted to 07:30Z", starts == [iso(adl(2027,4,6,18,dst=False)).replace("Z",".000Z"), iso(adl(2027,4,8,18,dst=False)).replace("Z",".000Z")], starts)

# until: nothing in July
r = requests.get(f"{BASE}/v1/practitioners/me/availability/occurrences", headers=h, params={"from": iso(adl(2027,7,1,0,dst=False)), "to": iso(adl(2027,7,31,0,dst=False))})
check("no occurrences after `until`", r.json()["occurrences"] == [], r.json()["occurrences"])
r = requests.get(f"{BASE}/v1/practitioners/me/availability/occurrences", headers=h, params={"from": iso(adl(2027,6,28,0,dst=False)), "to": iso(adl(2027,7,2,0,dst=False))})
check("the last occurrence is Tue 29 June (Thu 1 July is past `until`)", [o["startAt"][:10] for o in r.json()["occurrences"]] == ["2027-06-29"], [o["startAt"] for o in r.json()["occurrences"]])
# `until` is inclusive of the whole local day: a rule ending on Tue 29 June still has the 18:00 occurrence that day
r = requests.post(f"{BASE}/v1/practitioners/me/availability", headers=h, json={"startAt": iso(anchor_s), "endAt": iso(anchor_e), "status": "TENTATIVE", "recurrence": {"frequency": "WEEKLY", "byWeekday": ["TU"], "until": "2027-06-29", "timeZone": "Australia/Adelaide"}})
r = requests.get(f"{BASE}/v1/practitioners/me/availability/occurrences", headers=h, params={"from": iso(adl(2027,6,28,0,dst=False)), "to": iso(adl(2027,7,2,0,dst=False))})
check("`until` 29 June includes the 18:00 occurrence on 29 June itself", [o["startAt"][:13] for o in r.json()["occurrences"] if o["status"] == "TENTATIVE"] == ["2027-06-29T08"], [o["startAt"] for o in r.json()["occurrences"]])

# --- the evaluator consumes it: a Tuesday-night vacancy 11 weeks out FAILs ---------------
tue_s, tue_e = adl(2027, 3, 23, 20), adl(2027, 3, 24, 1)   # Tue 23 Mar 20:00–01:00 Adelaide (ACDT)
wed_s, wed_e = adl(2027, 3, 24, 9), adl(2027, 3, 24, 17)   # Wed daytime
def vac_at(s, e):
    return psql(f"INSERT INTO \"Vacancy\" (id, \"organisationId\", \"facilityId\", \"roleTemplateId\", \"startAt\", \"endAt\", status) VALUES (gen_random_uuid()::text, '{org}', '{fac}', '{rt_a}', '{iso(s)}', '{iso(e)}', 'SOURCING') RETURNING id;")
v_tue, v_wed = vac_at(tue_s, tue_e), vac_at(wed_s, wed_e)
d = requests.get(f"{BASE}/v1/vacancies/{v_tue}", headers=h).json()
avail = next(x for x in d["eligibility"]["results"] if x["type"] == "AVAILABILITY")
check("Tuesday-night vacancy 11 weeks out: AVAILABILITY FAILs on the recurring occurrence", d["eligibility"]["status"] == "INELIGIBLE" and avail["status"] == "FAIL" and "recurring block" in avail["explanation"], avail)
d = requests.get(f"{BASE}/v1/vacancies/{v_wed}", headers=h).json()
avail = next(x for x in d["eligibility"]["results"] if x["type"] == "AVAILABILITY")
check("Wednesday-daytime vacancy the same week: PASS", d["eligibility"]["status"] == "ELIGIBLE" and avail["status"] == "PASS", avail)

# --- and the matcher: excluded with the reason, regardless of requirement sets ------------
lst = {v["id"]: v for v in requests.get(f"{BASE}/v1/practitioners/me/vacancies", headers=h).json()}
check("vacancy list: Tuesday vacancy is excluded by availability with a recurring-block reason", lst[v_tue]["match"]["excluded"] is True and any("unavailable then (recurring block)" in r for r in lst[v_tue]["match"]["reasons"]), lst[v_tue]["match"])
check("vacancy list: Wednesday vacancy is not excluded", lst[v_wed]["match"]["excluded"] is False, lst[v_wed]["match"])
# an AVAILABLE recurring block covering Wednesdays makes it preferred
r = requests.post(f"{BASE}/v1/practitioners/me/availability", headers=h, json={"startAt": iso(adl(2027,1,6,8)), "endAt": iso(adl(2027,1,6,18)), "status": "AVAILABLE", "recurrence": {"frequency": "WEEKLY", "byWeekday": ["WE"], "timeZone": "Australia/Adelaide"}})
check("AVAILABLE Wednesday recurring block accepted", r.status_code == 201, r.text[:100])
lst = {v["id"]: v for v in requests.get(f"{BASE}/v1/practitioners/me/vacancies", headers=h).json()}
check("...Wednesday vacancy now reads 'Within your declared availability'", lst[v_wed]["match"]["preferred"] is True and "Within your declared availability" in lst[v_wed]["match"]["reasons"], lst[v_wed]["match"])

# --- daily every 2 days, DAILY needs no byWeekday ---------------------------------------
r = requests.post(f"{BASE}/v1/practitioners/me/availability", headers=h, json={"startAt": iso(adl(2027,8,1,22,dst=False)), "endAt": iso(adl(2027,8,2,6,dst=False)), "status": "UNAVAILABLE", "recurrence": {"frequency": "DAILY", "interval": 2, "timeZone": "Australia/Adelaide"}})
check("every-2-days rule accepted", r.status_code == 201 and r.json()["recurrenceDescription"] == "Repeats every 2 days (Australia/Adelaide)", r.text[:160])
r = requests.get(f"{BASE}/v1/practitioners/me/availability/occurrences", headers=h, params={"from": iso(adl(2027,8,1,0,dst=False)), "to": iso(adl(2027,8,8,0,dst=False))})
days = [o["startAt"][:10] for o in r.json()["occurrences"] if o["status"] == "UNAVAILABLE"]
check("week of every-2-days: 1, 3, 5, 7 Aug", days == ["2027-08-01", "2027-08-03", "2027-08-05", "2027-08-07"], days)

# --- deleting the anchor deletes the whole series ----------------------------------------
requests.delete(f"{BASE}/v1/practitioners/me/availability/{blk['id']}", headers=h).raise_for_status()
r = requests.get(f"{BASE}/v1/practitioners/me/availability/occurrences", headers=h, params={"from": iso(adl(2027,1,4,0)), "to": iso(adl(2027,1,16,0))})
check("deleting the block removes every occurrence", [o for o in r.json()["occurrences"] if o["status"] == "UNAVAILABLE"] == [])

print()
done("RECURRENCE")
