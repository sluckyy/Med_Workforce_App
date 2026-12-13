"""Commercial suite. See tests/api/lib.py for conventions."""
from lib import *  # noqa: F401,F403
NOW = NOW.replace(microsecond=0)

# --- fixtures: hospital org with workforce + procurement; agency org with an AGENCY_USER ---
org = psql(f"INSERT INTO \"Organisation\" (id, type, name, status, \"createdAt\") VALUES (gen_random_uuid()::text, 'HOSPITAL', 'CM Hospital {SUFFIX}', 'ACTIVE', now()) RETURNING id;")
fac = psql(f"INSERT INTO \"Facility\" (id, \"organisationId\", code, name) VALUES (gen_random_uuid()::text, '{org}', 'CM-{SUFFIX}', 'CM Facility {SUFFIX}') RETURNING id;")
agency_org = psql(f"INSERT INTO \"Organisation\" (id, type, name, status, \"createdAt\") VALUES (gen_random_uuid()::text, 'AGENCY', 'CM Agency {SUFFIX}', 'ACTIVE', now()) RETURNING id;")
admin = register(f"cm-admin-{SUFFIX}@example.com", "CM Admin")
psql(f"INSERT INTO \"OrganisationMembership\" (id, \"userId\", \"organisationId\", role, status, \"createdAt\") VALUES (gen_random_uuid()::text, '{admin['user']['id']}', '{org}', 'PLATFORM_SECURITY_ADMIN', 'ACTIVE', now());")
ah = auth(f"cm-admin-{SUFFIX}@example.com")
for role, o in (("MEDICAL_WORKFORCE", org), ("PROCUREMENT", org), ("SCOPE_APPROVER", org), ("AGENCY_USER", agency_org)):
    accept_invite(requests.post(f"{BASE}/v1/organisations/{o}/members", headers=ah, json={"email": f"cm-{role.lower()}-{SUFFIX}@example.com", "displayName": role, "role": role}))
wf, proc, scope_h, ag = (auth(f"cm-{r.lower()}-{SUFFIX}@example.com") for r in ("MEDICAL_WORKFORCE", "PROCUREMENT", "SCOPE_APPROVER", "AGENCY_USER"))
# agency on the panel, covering ED only, with an ED agreement and general terms
agency = requests.post(f"{BASE}/v1/commercial/agencies", headers=proc, json={"organisationId": agency_org, "categories": ["ED"]}).json()
requests.post(f"{BASE}/v1/commercial/agencies/{agency['id']}/agreements", headers=proc, json={"feeModel": "PERCENT", "terms": {"percent": 15}}).raise_for_status()
ed_agr = requests.post(f"{BASE}/v1/commercial/agencies/{agency['id']}/agreements", headers=proc, json={"feeModel": "PERCENT", "category": "ED", "terms": {"percent": 22}}).json()
# role templates: ED (category) and RURAL (category), each with a trivial published requirement set
def role(code, category):
    rt = requests.post(f"{BASE}/v1/organisations/{org}/role-templates", headers=scope_h, json={"code": f"{code}_{SUFFIX}", "name": f"{code} role {SUFFIX}", "category": category}).json()
    rs = requests.post(f"{BASE}/v1/organisations/{org}/role-templates/{rt['id']}/requirement-sets", headers=scope_h, json={"requirements": [{"code": "AVAIL", "type": "AVAILABILITY", "hard": True, "evaluator": "availableForWindow", "parameters": {}}]}).json()["id"]
    requests.post(f"{BASE}/v1/organisations/{org}/role-templates/{rt['id']}/requirement-sets/{rs}/publish", headers=scope_h).raise_for_status()
    psql(f"UPDATE \"RoleTemplate\" SET \"defaultRequirementSetId\" = '{rs}' WHERE id = '{rt['id']}' AND \"defaultRequirementSetId\" IS NULL;")
    return rt
ed_rt, rural_rt = role("ED", "ED"), role("RURAL", "RURAL_GENERALIST")
check("role template carries its category", ed_rt.get("category") == "ED", ed_rt)

# --- sourcing policy: direct pool first (24h), then panel agencies, then all --------------
r = requests.post(f"{BASE}/v1/organisations/{org}/sourcing-policies", headers=wf, json={"name": "Direct first", "stages": [{"audience": "DIRECT_POOL", "durationHours": 24}, {"audience": "PANEL_AGENCY", "durationHours": 48}, {"audience": "ALL"}]})
check("policy created by workforce staff", r.status_code == 201, r.text[:120]); policy = r.json()
r = requests.post(f"{BASE}/v1/organisations/{org}/sourcing-policies", headers=wf, json={"name": "Bad", "stages": [{"audience": "DIRECT_POOL"}, {"audience": "ALL"}]})
check("a non-final stage without a duration is a 400", r.status_code == 400, r.status_code)
r = requests.post(f"{BASE}/v1/organisations/{org}/sourcing-policies", headers=wf, json={"name": "Bad", "stages": [{"audience": "EVERYONE"}]})
check("an unknown audience is a 400", r.status_code == 400, r.status_code)
S, E = NOW + timedelta(days=12), NOW + timedelta(days=12, hours=8)
r = requests.post(f"{BASE}/v1/organisations/{org}/vacancies", headers=wf, json={"roleTemplateId": ed_rt["id"], "facilityId": fac, "startAt": iso(S), "endAt": iso(E), "sourcingPolicyId": policy["id"]})
check("a vacancy cannot use an unpublished policy (409)", r.status_code == 409, (r.status_code, r.text[:80]))
requests.post(f"{BASE}/v1/organisations/{org}/sourcing-policies/{policy['id']}/publish", headers=proc).raise_for_status()
r = requests.post(f"{BASE}/v1/organisations/{org}/vacancies", headers=wf, json={"roleTemplateId": ed_rt["id"], "facilityId": fac, "startAt": iso(S), "endAt": iso(E), "sourcingPolicyId": policy["id"]})
check("vacancy created with the published policy and inherits the ED category", r.status_code == 201 and r.json()["category"] == "ED" and r.json()["sourcingPolicyId"] == policy["id"], r.text[:160]); vac = r.json()
requests.post(f"{BASE}/v1/organisations/{org}/vacancies/{vac['id']}/approve", headers=wf).raise_for_status()
r = requests.post(f"{BASE}/v1/organisations/{org}/vacancies/{vac['id']}/open-for-candidates", headers=wf)
check("opening starts the cascade in DIRECT_POOL_OPEN with agencies not admitted", r.status_code == 200 and r.json()["sourcing"]["stage"] == "DIRECT_POOL_OPEN" and r.json()["sourcing"]["directApplicantsAdmitted"] is True and r.json()["sourcing"]["agenciesAdmitted"] is False and r.json()["sourcing"]["nextStageAt"], r.json().get("sourcing"))

# agency side during DIRECT_POOL
r = requests.get(f"{BASE}/v1/commercial/agency/vacancies", headers=ag)
check("agency portal does not list a vacancy in its direct-pool stage", vac["id"] not in [v["id"] for v in r.json()], [v["id"] for v in r.json()])
r = requests.post(f"{BASE}/v1/commercial/agency/proposals", headers=ag, json={"vacancyId": vac["id"], "email": f"cm-admin-{SUFFIX}@example.com"})
check("agency proposal during the direct-pool stage is refused (409 naming the stage)", r.status_code == 409 and "DIRECT_POOL_OPEN" in r.text, (r.status_code, r.text[:100]))
# doctor side during DIRECT_POOL
doc = register(f"cm-doc-{SUFFIX}@example.com", "Dr CM"); dh = {"Authorization": f"Bearer {doc['accessToken']}"}
r = requests.post(f"{BASE}/v1/vacancies/{vac['id']}/apply", headers=dh)
check("a doctor can apply directly in the direct-pool stage", r.status_code == 201, (r.status_code, r.text[:80]))
d = requests.get(f"{BASE}/v1/vacancies/{vac['id']}", headers=dh).json()
check("vacancy detail shows the sourcing stage to the doctor", d["sourcing"]["stage"] == "DIRECT_POOL_OPEN", d.get("sourcing"))

# staff advance → PANEL_AGENCY
r = requests.post(f"{BASE}/v1/organisations/{org}/vacancies/{vac['id']}/sourcing/advance", headers=wf)
check("staff can advance the cascade early to PANEL_AGENCY_OPEN", r.status_code == 200 and r.json()["stage"] == "PANEL_AGENCY_OPEN" and r.json()["agenciesAdmitted"] and not r.json()["directApplicantsAdmitted"], r.text[:160])
check("advance is audited", psql(f"""SELECT count(*) FROM "AuditEvent" WHERE "eventType" = 'commercial.sourcing.advance' AND "resourceId" = '{vac['id']}';""") == "1")
doc2 = register(f"cm-doc2-{SUFFIX}@example.com", "Dr CM Two")
r = requests.post(f"{BASE}/v1/vacancies/{vac['id']}/apply", headers={"Authorization": f"Bearer {doc2['accessToken']}"})
check("direct application during the panel-agency stage is refused (409)", r.status_code == 409 and "PANEL_AGENCY_OPEN" in r.text, (r.status_code, r.text[:100]))
r = requests.get(f"{BASE}/v1/commercial/agency/vacancies", headers=ag)
listed = next((v for v in r.json() if v["id"] == vac["id"]), None)
check("agency portal now lists the vacancy with its category and stage", listed and listed["category"] == "ED" and listed["sourcing"]["stage"] == "PANEL_AGENCY_OPEN", listed and listed.get("sourcing"))

# category-matched agreement on a registered candidate
r = requests.post(f"{BASE}/v1/commercial/agency/proposals", headers=ag, json={"vacancyId": vac["id"], "email": f"cm-doc2-{SUFFIX}@example.com"})
check("proposal for a registered practitioner is accepted", r.status_code == 201 and r.json()["registered"] is True and r.json()["candidateId"], r.text[:160])
mine = requests.get(f"{BASE}/v1/commercial/agency/proposals", headers=ag).json()
p2 = next(p for p in mine if p["id"] == r.json()["id"])
check("...with the ED-specific agreement (22%) snapshotted, not the general 15%", p2["rateFeeSnapshot"]["agreementId"] == ed_agr["id"] and p2["rateFeeSnapshot"]["terms"]["percent"] == 22 and p2["rateFeeSnapshot"]["category"] == "ED", p2["rateFeeSnapshot"])

# represented (unregistered) candidate
ext_email = f"cm-external-{SUFFIX}@example.com"
r = requests.post(f"{BASE}/v1/commercial/agency/proposals", headers=ag, json={"vacancyId": vac["id"], "email": ext_email})
check("unregistered email without representedCandidate is a 404 that says how", r.status_code == 404 and "representedCandidate" in r.text, (r.status_code, r.text[:100]))
r = requests.post(f"{BASE}/v1/commercial/agency/proposals", headers=ag, json={"vacancyId": vac["id"], "email": ext_email, "representedCandidate": {"displayName": "Dr External", "ahpraNumber": "MED0001234567"}})
check("represented candidate proposal is accepted with no candidate yet", r.status_code == 201 and r.json()["registered"] is False and r.json()["candidateId"] is None, r.text[:160]); rep_prop = r.json()
staff_list = requests.get(f"{BASE}/v1/organisations/{org}/vacancies/{vac['id']}/agency-proposals", headers=wf).json()
sp = next(p for p in staff_list if p["id"] == rep_prop["id"])
check("staff see it as unregistered with the represented identity", sp["registered"] is False and sp["candidateStatus"] is None and sp["representedIdentity"]["displayName"] == "Dr External", sp)
# the person registers → resolved
ext = register(ext_email, "Dr External Real")
staff_list = requests.get(f"{BASE}/v1/organisations/{org}/vacancies/{vac['id']}/agency-proposals", headers=wf).json()
sp = next(p for p in staff_list if p["id"] == rep_prop["id"])
check("registering with that email resolves the proposal into an AGENCY_PROPOSED candidate", sp["registered"] is True and sp["candidateStatus"] == "AGENCY_PROPOSED" and sp["candidateId"], sp)
check("resolution audited", psql(f"""SELECT count(*) FROM "AuditEvent" WHERE "eventType" = 'commercial.proposal.resolve' AND "resourceId" = '{rep_prop['id']}' AND outcome = 'success';""") == "1")
cand_src = psql(f"""SELECT "sourceType" || ':' || coalesce("sourceId",'') FROM "Candidate" WHERE id = '{sp['candidateId']}';""")
check("the resolved candidate is sourced from the agency", cand_src == f"AGENCY:{agency['id']}", cand_src)

# category coverage: a RURAL vacancy is invisible to an ED-only agency and refused
r = requests.post(f"{BASE}/v1/organisations/{org}/vacancies", headers=wf, json={"roleTemplateId": rural_rt["id"], "facilityId": fac, "startAt": iso(S + timedelta(days=1)), "endAt": iso(E + timedelta(days=1))})
rural = r.json(); requests.post(f"{BASE}/v1/organisations/{org}/vacancies/{rural['id']}/approve", headers=wf).raise_for_status(); requests.post(f"{BASE}/v1/organisations/{org}/vacancies/{rural['id']}/open-for-candidates", headers=wf).raise_for_status()
r = requests.get(f"{BASE}/v1/commercial/agency/vacancies", headers=ag)
check("ED-only agency does not see the RURAL_GENERALIST vacancy", rural["id"] not in [v["id"] for v in r.json()])
r = requests.post(f"{BASE}/v1/commercial/agency/proposals", headers=ag, json={"vacancyId": rural["id"], "email": f"cm-doc2-{SUFFIX}@example.com"})
check("...and a proposal into it is 403 naming the category", r.status_code == 403 and "RURAL_GENERALIST" in r.text, (r.status_code, r.text[:100]))
d = requests.get(f"{BASE}/v1/vacancies/{rural['id']}", headers=dh).json()
check("a vacancy with no policy is open to ALL from the start", d["sourcing"]["stage"] == "ALL_OPEN" and d["sourcing"]["policyName"] is None, d.get("sourcing"))

# vacancy-level category override + lazy roll-forward by time
r = requests.post(f"{BASE}/v1/organisations/{org}/vacancies", headers=wf, json={"roleTemplateId": rural_rt["id"], "facilityId": fac, "startAt": iso(S + timedelta(days=2)), "endAt": iso(E + timedelta(days=2)), "category": "ED", "sourcingPolicyId": policy["id"]})
ov = r.json(); check("vacancy category overrides the role template's", ov["category"] == "ED", ov.get("category"))
requests.post(f"{BASE}/v1/organisations/{org}/vacancies/{ov['id']}/approve", headers=wf).raise_for_status(); requests.post(f"{BASE}/v1/organisations/{org}/vacancies/{ov['id']}/open-for-candidates", headers=wf).raise_for_status()
# push the run's clock back 73h: 24h direct + 48h agency both elapsed → ALL
psql(f"""UPDATE "SourcingRun" SET "openedAt" = now() - interval '73 hours', "stageHistoryJson" = jsonb_build_array(jsonb_build_object('index', 0, 'stage', 'DIRECT_POOL_OPEN', 'enteredAt', to_char(now() - interval '73 hours', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))) WHERE "vacancyId" = '{ov['id']}';""")
st = requests.get(f"{BASE}/v1/organisations/{org}/vacancies/{ov['id']}/sourcing", headers=wf).json()
check("elapsed stages roll forward lazily on read to ALL_OPEN (both audiences admitted)", st["stage"] == "ALL_OPEN" and st["directApplicantsAdmitted"] and st["agenciesAdmitted"] and st["isLastStage"], st)
r = requests.post(f"{BASE}/v1/organisations/{org}/vacancies/{ov['id']}/sourcing/advance", headers=wf)
check("advancing past the last stage is a 409", r.status_code == 409, r.status_code)

print()
# --- panel notification when a stage opens to agencies ---------------------------------------
# The advance to PANEL_AGENCY_OPEN above should have queued one email per AGENCY_USER of each
# eligible agency (SKIPPED locally: no provider), recorded against the vacancy.
rows = psql(f"""SELECT count(*) FROM "OutboundEmail" WHERE "resourceType" = 'Vacancy' AND "resourceId" = '{vac['id']}' AND "to" = 'cm-agency_user-{SUFFIX}@example.com';""")
check("opening a stage to agencies queues a panel notification to the eligible agency's user", rows == "1", rows)
rows = psql(f"""SELECT count(*) FROM "OutboundEmail" WHERE "resourceType" = 'Vacancy' AND "resourceId" = '{rural['id']}' AND "to" = 'cm-agency_user-{SUFFIX}@example.com';""")
check("...but not for a vacancy outside the agency's categories", rows == "0", rows)
requests.get(f"{BASE}/v1/commercial/agency/vacancies", headers=ag)
rows = psql(f"""SELECT count(*) FROM "OutboundEmail" WHERE "resourceType" = 'Vacancy' AND "resourceId" = '{vac['id']}' AND "to" = 'cm-agency_user-{SUFFIX}@example.com';""")
check("re-reading the vacancy does not notify again (once per stage)", rows == "1", rows)

# --- candidate consent ---------------------------------------------------------------------------
cons = psql(f"""SELECT count(*) FROM "OutboundEmail" WHERE "resourceType" = 'AgencyProposal' AND "resourceId" = '{rep_prop['id']}' AND "to" = '{ext_email}';""")
check("a proposal queues a consent email to the candidate", cons == "1", cons)
import hashlib, secrets
raw = secrets.token_hex(32)
psql(f"""UPDATE "AgencyProposal" SET "consentTokenHash" = '{hashlib.sha256(raw.encode()).hexdigest()}' WHERE id = '{rep_prop['id']}';""")
r = requests.get(f"{BASE}/v1/commercial/consent/{raw}", headers=XFF)
check("consent page data names the agency, the role and pending status", r.status_code == 200 and r.json()["agency"] == f"CM Agency {SUFFIX}" and r.json()["vacancy"]["roleTemplate"].startswith("ED role") and r.json()["consent"]["status"] == "PENDING", r.text[:160])
check("consent token is unknown to the staff/agency lists (hash only)", "consentTokenHash" not in requests.get(f"{BASE}/v1/organisations/{org}/vacancies/{vac['id']}/agency-proposals", headers=wf).text)
r = requests.post(f"{BASE}/v1/commercial/consent/{raw}", json={"decision": "DECLINE"}, headers=XFF)
check("declining withdraws the proposal", r.status_code == 200 and r.json()["consent"] == "DECLINED" and r.json()["proposalStatus"] == "WITHDRAWN", r.text[:120])
sp = next(p for p in requests.get(f"{BASE}/v1/organisations/{org}/vacancies/{vac['id']}/agency-proposals", headers=wf).json() if p["id"] == rep_prop["id"])
check("staff see WITHDRAWN with consent declined and the candidate withdrawn", sp["status"] == "WITHDRAWN" and sp["consent"]["status"] == "DECLINED" and sp["candidateStatus"] == "WITHDRAWN", (sp["status"], sp["consent"], sp["candidateStatus"]))
check("a second answer is refused (409)", requests.post(f"{BASE}/v1/commercial/consent/{raw}", json={"decision": "CONFIRM"}, headers=XFF).status_code == 409)
check("decline audited", psql(f"""SELECT count(*) FROM "AuditEvent" WHERE "eventType" = 'commercial.proposal.consent.decline' AND "resourceId" = '{rep_prop['id']}';""") == "1")
raw2 = secrets.token_hex(32)
psql(f"""UPDATE "AgencyProposal" SET "consentTokenHash" = '{hashlib.sha256(raw2.encode()).hexdigest()}' WHERE id = '{p2['id']}';""")
r = requests.post(f"{BASE}/v1/commercial/consent/{raw2}", json={"decision": "CONFIRM"}, headers=XFF)
check("confirming leaves the proposal SUBMITTED with consent confirmed", r.status_code == 200 and r.json()["consent"] == "CONFIRMED" and r.json()["proposalStatus"] == "SUBMITTED", r.text[:120])
check("an unknown consent token is 404", requests.get(f"{BASE}/v1/commercial/consent/nope", headers=XFF).status_code == 404)

# --- agency performance -------------------------------------------------------------------------
r = requests.get(f"{BASE}/v1/commercial/agencies/performance", headers=proc)
me_row = next((a for a in r.json()["agencies"] if a["agencyId"] == agency["id"]), None)
check("performance lists the agency with proposal counts and consent tallies", r.status_code == 200 and me_row and me_row["proposals"]["submitted"] == 2 and me_row["proposals"]["withdrawn"] == 1 and me_row["proposals"]["consentConfirmed"] == 1 and me_row["proposals"]["consentDeclined"] == 1 and me_row["proposals"]["represented"] == 1, me_row and me_row["proposals"])
check("fill rate is 0% with nothing accepted yet, median response time is a number", me_row and me_row["fillRate"] == 0 and isinstance(me_row["medianResponseHours"], (int, float)), me_row and (me_row["fillRate"], me_row["medianResponseHours"]))
check("an agency user cannot read performance", requests.get(f"{BASE}/v1/commercial/agencies/performance", headers=ag).status_code == 403)
check("workforce staff can", requests.get(f"{BASE}/v1/commercial/agencies/performance", headers=wf).status_code == 200)

done("COMMERCIAL")
print(f"ORG={org}\nWF_EMAIL=cm-medical_workforce-{SUFFIX}@example.com\nAG_EMAIL=cm-agency_user-{SUFFIX}@example.com\nVAC_ID={vac['id']}\nSUFFIX={SUFFIX}")
