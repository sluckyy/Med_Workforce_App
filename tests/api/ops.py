"""Operations suite: outbound email queue (retry, dead-letter, admin re-queue)
and the Postgres-backed rate-limit store. See tests/api/lib.py for conventions."""
from lib import *  # noqa: F401,F403

org = make_org(f"Ops Org {SUFFIX}")
admin_email = f"ops-admin-{SUFFIX}@example.com"
ah = make_admin(admin_email, org)
doc = register(f"ops-doc-{SUFFIX}@example.com", "Dr Ops")
dh = bearer(doc["accessToken"])

# --- a real notification path records a SKIPPED row locally (no provider) ----
r = requests.post(f"{BASE}/v1/auth/password-reset/request", json={"email": f"ops-doc-{SUFFIX}@example.com"}, headers=XFF)
check("reset request accepted", r.status_code == 202, r.status_code)
row = psql(f"""SELECT status || '|' || coalesce("lastError",'') FROM "OutboundEmail" WHERE "resourceId" = '{doc['user']['id']}' ORDER BY "createdAt" DESC LIMIT 1;""")
check("the attempt is recorded as a SKIPPED queue row naming the reason", row == "SKIPPED|email provider not configured", row)

# --- retry schedule and dead-letter, driven through the worker's tick ----------
def seed_row(attempts=0):
    return psql(f"""INSERT INTO "OutboundEmail" (id, "to", subject, body, status, attempts, "nextAttemptAt", "resourceType", "resourceId", "createdAt", "updatedAt")
        VALUES (gen_random_uuid()::text, 'ops-{SUFFIX}@example.com', 'Ops test {SUFFIX}', 'body', 'RETRYING', {attempts}, now() - interval '1 minute', 'OpsTest', '{SUFFIX}', now(), now()) RETURNING id;""")
rid = seed_row()
r = requests.post(f"{BASE}/v1/admin/outbound-email/process-due", headers=ah)
check("admin can run a worker tick", r.status_code == 200 and r.json()["processed"] >= 1, r.text[:80])
state = psql(f"""SELECT status || '|' || attempts || '|' || coalesce(to_char("nextAttemptAt" - now(), 'MI'), '') FROM "OutboundEmail" WHERE id = '{rid}';""")
check("a failed attempt schedules the next one ~1 minute out and stays RETRYING", state.startswith("RETRYING|1|00") or state.startswith("RETRYING|1|01"), state)
r = requests.post(f"{BASE}/v1/admin/outbound-email/process-due", headers=ah)
check("a row not yet due is not re-attempted", psql(f"""SELECT attempts FROM "OutboundEmail" WHERE id = '{rid}';""") == "1")
# walk it through the schedule by pulling nextAttemptAt back each time
for expected in (2, 3, 4, 5):
    psql(f"""UPDATE "OutboundEmail" SET "nextAttemptAt" = now() - interval '1 second' WHERE id = '{rid}';""")
    requests.post(f"{BASE}/v1/admin/outbound-email/process-due", headers=ah)
    check(f"attempt {expected} recorded with a later next attempt", psql(f"""SELECT attempts || '|' || status FROM "OutboundEmail" WHERE id = '{rid}';""") == f"{expected}|RETRYING")
psql(f"""UPDATE "OutboundEmail" SET "nextAttemptAt" = now() - interval '1 second' WHERE id = '{rid}';""")
requests.post(f"{BASE}/v1/admin/outbound-email/process-due", headers=ah)
check("the sixth failure dead-letters the row", psql(f"""SELECT attempts || '|' || status FROM "OutboundEmail" WHERE id = '{rid}';""") == "6|DEAD")
check("dead-letter is audited", psql(f"""SELECT count(*) FROM "AuditEvent" WHERE "eventType" = 'notification.email.dead' AND "metadataJson"->>'outboundEmailId' = '{rid}';""") == "1")

# --- admin view and re-queue ---------------------------------------------------------
r = requests.get(f"{BASE}/v1/admin/outbound-email", headers=ah)
mine = next((x for x in r.json() if x["id"] == rid), None)
check("admin list shows the dead row with attempts and last error, never the body", r.status_code == 200 and mine and mine["status"] == "DEAD" and mine["attempts"] == 6 and mine["lastError"] and "body" not in mine, mine)
check("a doctor cannot read the admin list", requests.get(f"{BASE}/v1/admin/outbound-email", headers=dh).status_code == 403)
r = requests.post(f"{BASE}/v1/admin/outbound-email/{rid}/retry", headers=ah)
check("admin re-queue puts it back to RETRYING, due now (audited)", r.status_code == 200 and r.json()["status"] == "RETRYING" and psql(f"""SELECT count(*) FROM "AuditEvent" WHERE "eventType" = 'notification.email.requeue' AND "resourceId" = '{rid}';""") == "1", r.text[:120])
requests.post(f"{BASE}/v1/admin/outbound-email/process-due", headers=ah)
check("...and the next failure dead-letters it again (attempts keep counting)", psql(f"""SELECT attempts || '|' || status FROM "OutboundEmail" WHERE id = '{rid}';""") == "7|DEAD")
r = requests.post(f"{BASE}/v1/admin/outbound-email/{rid}/retry", headers=ah)
sent = psql(f"""INSERT INTO "OutboundEmail" (id, "to", subject, body, status, attempts, "resourceType", "resourceId", "createdAt", "updatedAt", "sentAt") VALUES (gen_random_uuid()::text, 'x@example.com', 's', 'b', 'SENT', 1, 'OpsTest', '{SUFFIX}', now(), now(), now()) RETURNING id;""")
check("a SENT row cannot be re-queued", requests.post(f"{BASE}/v1/admin/outbound-email/{sent}/retry", headers=ah).status_code == 404)

# --- two workers never process the same row: claim marks it PENDING ----------------
rid2 = seed_row()
import threading
results = []
def tick(): results.append(requests.post(f"{BASE}/v1/admin/outbound-email/process-due", headers=ah).json()["processed"])
ts = [threading.Thread(target=tick) for _ in range(4)]; [t.start() for t in ts]; [t.join() for t in ts]
check("concurrent ticks claim the row exactly once (attempts == 1)", psql(f"""SELECT attempts FROM "OutboundEmail" WHERE id = '{rid2}';""") == "1", (results, psql(f"""SELECT attempts FROM "OutboundEmail" WHERE id = '{rid2}';""")))

# --- shared rate-limit store ---------------------------------------------------------------
ip = f"10.{SUFFIX % 200 + 20}.9.9"
for n in range(3):
    requests.post(f"{BASE}/v1/auth/password-reset/request", json={"email": f"rl-{SUFFIX}-{n}@example.com"}, headers={"X-Forwarded-For": ip})
bucket = psql(f"""SELECT "routeKey" || '|' || count FROM "RateLimitBucket" WHERE key = '{ip}';""")
check("hits on a limited route are counted in the shared RateLimitBucket table", bucket == "POST /v1/auth/password-reset/request|3", bucket)
r = requests.post(f"{BASE}/v1/auth/password-reset/request", json={"email": f"rl-{SUFFIX}-x@example.com"}, headers={"X-Forwarded-For": ip})
check("rate-limit headers come from the shared count", r.headers.get("x-ratelimit-remaining") == "6" and r.headers.get("x-ratelimit-limit") == "10", {k: v for k, v in r.headers.items() if "ratelimit" in k.lower()})
psql(f"""UPDATE "RateLimitBucket" SET count = 10 WHERE key = '{ip}';""")
r = requests.post(f"{BASE}/v1/auth/password-reset/request", json={"email": f"rl-{SUFFIX}-y@example.com"}, headers={"X-Forwarded-For": ip})
check("a count written by another replica is honoured (429 once the shared bucket is full)", r.status_code == 429, r.status_code)
psql(f"""UPDATE "RateLimitBucket" SET "expiresAt" = now() - interval '1 second' WHERE key = '{ip}';""")
r = requests.post(f"{BASE}/v1/auth/password-reset/request", json={"email": f"rl-{SUFFIX}-z@example.com"}, headers={"X-Forwarded-For": ip})
check("an expired bucket starts a fresh window", r.status_code == 202 and r.headers.get("x-ratelimit-remaining") == "9", (r.status_code, r.headers.get("x-ratelimit-remaining")))

done("OPS")
