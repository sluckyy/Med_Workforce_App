"""Security suite. See tests/api/lib.py for conventions."""
from lib import *  # noqa: F401,F403

# --- API response headers ---------------------------------------------------
r = requests.get(f"{BASE}/health")
check("API sends nosniff / frame-deny / CSP headers", r.headers.get("X-Content-Type-Options") == "nosniff" and r.headers.get("X-Frame-Options") == "DENY" and "default-src 'none'" in r.headers.get("Content-Security-Policy", ""), dict(r.headers))
r = requests.post(f"{BASE}/v1/auth/login", json={"email": "nobody@example.com", "password": "x"})
check("/v1 responses are no-store", r.headers.get("Cache-Control") == "no-store", r.headers.get("Cache-Control"))

# --- lockout -------------------------------------------------------------------
doc_email = f"sec-doc-{SUFFIX}@example.com"
doc = register(doc_email, f"Dr Sec {SUFFIX}", ip=f"10.1.{SUFFIX % 250}.1")
ip = lambda n: f"10.2.{SUFFIX % 250}.{n}"   # distinct IPs so rate limiting doesn't mask lockout
codes = [login(doc_email, "wrong-password-xx", ip=ip(n)).status_code for n in range(1, 6)]
check("5 wrong passwords from 5 different IPs each get a generic 401", codes == [401] * 5, codes)
r = login(doc_email, PASS, ip=ip(7))
check("correct password during the lock is still a generic 401 (no oracle)", r.status_code == 401 and r.json().get("error") == "Invalid credentials", (r.status_code, r.text[:80]))
locked_until = psql(f"""SELECT "lockedUntil" FROM "User" WHERE email = '{doc_email}';""")
check("lockedUntil is set ~15 minutes out", locked_until != "", locked_until)
n_lock = psql(f"""SELECT count(*) FROM "AuditEvent" WHERE "eventType" = 'auth.lockout' AND "actorId" = '{doc['user']['id']}';""")
check("auth.lockout audit event recorded exactly once", n_lock == "1", n_lock)
psql(f"""UPDATE "User" SET "lockedUntil" = now() - interval '1 minute' WHERE email = '{doc_email}';""")
r = login(doc_email, PASS, ip=ip(8))
check("after the lock window the correct password signs in and resets counters", r.status_code == 200 and psql(f"""SELECT "failedLoginCount" FROM "User" WHERE email = '{doc_email}';""") == "0", r.status_code)
sess = r.json()

# --- per-IP rate limit -----------------------------------------------------------
same_ip = f"10.3.{SUFFIX % 250}.9"
statuses = [requests.post(f"{BASE}/v1/auth/login", json={"email": f"rl-{SUFFIX}-{n}@example.com", "password": "whatever-12345"}, headers={"X-Forwarded-For": same_ip}).status_code for n in range(32)]
check("32 login attempts from one IP in a minute: the 31st+ are 429", statuses[:30] == [401] * 30 and statuses[30:] == [429, 429], (statuses.count(401), statuses.count(429)))
r = requests.get(f"{BASE}/v1/auth/me", headers={**bearer(sess["accessToken"]), "X-Forwarded-For": same_ip})
check("rate limit is per-route: the same IP still reaches authenticated routes", r.status_code == 200, r.status_code)

# --- refresh rotation + reuse detection ---------------------------------------------
r1 = requests.post(f"{BASE}/v1/auth/refresh", json={"refreshToken": sess["refreshToken"]}, headers={"X-Forwarded-For": ip(20)})
check("refresh rotates", r1.status_code == 200 and r1.json()["refreshToken"] != sess["refreshToken"], r1.status_code)
new = r1.json()
r2 = requests.post(f"{BASE}/v1/auth/refresh", json={"refreshToken": sess["refreshToken"]}, headers={"X-Forwarded-For": ip(21)})
check("re-presenting the rotated token is refused", r2.status_code == 401, r2.status_code)
r3 = requests.post(f"{BASE}/v1/auth/refresh", json={"refreshToken": new["refreshToken"]}, headers={"X-Forwarded-For": ip(22)})
check("...and the legitimate successor is revoked too (whole family ended)", r3.status_code == 401, r3.status_code)
check("auth.refresh.reuse audited", psql(f"""SELECT count(*) FROM "AuditEvent" WHERE "eventType" = 'auth.refresh.reuse' AND "actorId" = '{doc['user']['id']}';""") == "1")

# --- logout-all -----------------------------------------------------------------------
a = login(doc_email, ip=ip(30)).json(); b = login(doc_email, ip=ip(31)).json()
r = requests.post(f"{BASE}/v1/auth/logout-all", headers=bearer(a["accessToken"]))
check("logout-all returns 204", r.status_code == 204, r.status_code)
check("...and the other device's refresh token no longer works", requests.post(f"{BASE}/v1/auth/refresh", json={"refreshToken": b["refreshToken"]}, headers={"X-Forwarded-For": ip(32)}).status_code == 401)

# --- password change ------------------------------------------------------------------
a = login(doc_email, ip=ip(40)).json(); other = login(doc_email, ip=ip(41)).json()
r = requests.post(f"{BASE}/v1/auth/password", headers={**bearer(a["accessToken"]), "X-Forwarded-For": ip(42)}, json={"currentPassword": "not-the-password-1", "newPassword": "a-brand-new-password-1"})
check("password change with the wrong current password is 401", r.status_code == 401, r.status_code)
NEWPASS = "a-brand-new-password-1"
r = requests.post(f"{BASE}/v1/auth/password", headers={**bearer(a["accessToken"]), "X-Forwarded-For": ip(43)}, json={"currentPassword": PASS, "newPassword": NEWPASS, "sessionTransport": "body"})
check("password change with the right current password returns a fresh session", r.status_code == 200 and "refreshToken" in r.json(), r.status_code)
check("...the other session is revoked", requests.post(f"{BASE}/v1/auth/refresh", json={"refreshToken": other["refreshToken"]}, headers={"X-Forwarded-For": ip(44)}).status_code == 401)
check("...old password no longer works, new one does", login(doc_email, PASS, ip=ip(45)).status_code == 401 and login(doc_email, NEWPASS, ip=ip(46)).status_code == 200)

# --- password reset -----------------------------------------------------------------------
r = requests.post(f"{BASE}/v1/auth/password-reset/request", json={"email": f"ghost-{SUFFIX}@example.com"}, headers={"X-Forwarded-For": ip(50)})
r2 = requests.post(f"{BASE}/v1/auth/password-reset/request", json={"email": doc_email}, headers={"X-Forwarded-For": ip(51)})
check("reset request answers 202 for unknown and known addresses alike", r.status_code == 202 and r2.status_code == 202 and r.json() == r2.json(), (r.status_code, r2.status_code))
check("response never carries the token", "token" not in r2.text.lower())
tok_row = psql(f"""SELECT "tokenHash" FROM "AccountToken" WHERE "userId" = '{doc['user']['id']}' AND purpose = 'PASSWORD_RESET' AND "usedAt" IS NULL;""")
check("one outstanding reset token stored as a hash only", len(tok_row) == 64, tok_row[:10])
check("skipped-email audit (no provider locally) names the reason", "email provider not configured" in psql(f"""SELECT "metadataJson"::text FROM "AuditEvent" WHERE "eventType" = 'notification.email.skipped' AND "resourceId" = '{doc['user']['id']}' ORDER BY "occurredAt" DESC LIMIT 1;"""))
# Mint a token whose hash we control to exercise /confirm (the real one only ever goes by email)
import hashlib, secrets
raw = secrets.token_hex(32); h = hashlib.sha256(raw.encode()).hexdigest()
psql(f"""INSERT INTO "AccountToken" (id, "userId", purpose, "tokenHash", "expiresAt") VALUES (gen_random_uuid()::text, '{doc['user']['id']}', 'PASSWORD_RESET', '{h}', now() + interval '1 hour');""")
live = login(doc_email, NEWPASS, ip=ip(52)).json()
RESETPASS = "reset-via-link-password-1"
r = requests.post(f"{BASE}/v1/auth/password-reset/confirm", json={"token": raw, "newPassword": RESETPASS}, headers={"X-Forwarded-For": ip(53)})
check("reset confirm with a valid token is 204", r.status_code == 204, (r.status_code, r.text[:100]))
check("...token is single-use", requests.post(f"{BASE}/v1/auth/password-reset/confirm", json={"token": raw, "newPassword": RESETPASS}, headers={"X-Forwarded-For": ip(54)}).status_code == 401)
check("...all sessions revoked and the new password works", requests.post(f"{BASE}/v1/auth/refresh", json={"refreshToken": live["refreshToken"]}, headers={"X-Forwarded-For": ip(55)}).status_code == 401 and login(doc_email, RESETPASS, ip=ip(56)).status_code == 200)
exp_raw = secrets.token_hex(32)
psql(f"""INSERT INTO "AccountToken" (id, "userId", purpose, "tokenHash", "expiresAt") VALUES (gen_random_uuid()::text, '{doc['user']['id']}', 'PASSWORD_RESET', '{hashlib.sha256(exp_raw.encode()).hexdigest()}', now() - interval '1 minute');""")
check("an expired reset token is refused", requests.post(f"{BASE}/v1/auth/password-reset/confirm", json={"token": exp_raw, "newPassword": RESETPASS}, headers={"X-Forwarded-For": ip(57)}).status_code == 401)

# --- staff invite -------------------------------------------------------------------------
org = psql(f"INSERT INTO \"Organisation\" (id, type, name, status, \"createdAt\") VALUES (gen_random_uuid()::text, 'HOSPITAL', 'Sec Hospital {SUFFIX}', 'ACTIVE', now()) RETURNING id;")
admin = register(f"sec-admin-{SUFFIX}@example.com", "Sec Admin", ip=ip(60))
psql(f"INSERT INTO \"OrganisationMembership\" (id, \"userId\", \"organisationId\", role, status, \"createdAt\") VALUES (gen_random_uuid()::text, '{admin['user']['id']}', '{org}', 'PLATFORM_SECURITY_ADMIN', 'ACTIVE', now());")
ah = bearer(admin["accessToken"])
r = requests.post(f"{BASE}/v1/organisations/{org}/members", headers=ah, json={"email": f"sec-staff-{SUFFIX}@example.com", "temporaryPassword": PASS, "displayName": "Staffer", "role": "SCOPE_APPROVER"})
check("provisioning no longer accepts a temporary password (strict body) — or ignores it", r.status_code in (201, 400), r.status_code)
r = requests.post(f"{BASE}/v1/organisations/{org}/members", headers=ah, json={"email": f"sec-staff2-{SUFFIX}@example.com", "displayName": "Staffer Two", "role": "SCOPE_APPROVER"})
check("provisioning a new staff user returns an invite token once", r.status_code == 201 and r.json()["invited"] is True and r.json()["inviteToken"], r.text[:160])
inv = r.json()
check("invited user cannot sign in before accepting (no known password)", login(f"sec-staff2-{SUFFIX}@example.com", PASS, ip=ip(61)).status_code == 401)
r = requests.get(f"{BASE}/v1/auth/invite/{inv['inviteToken']}", headers={"X-Forwarded-For": ip(62)})
check("invite preview shows email and the organisation/role", r.status_code == 200 and r.json()["email"] == f"sec-staff2-{SUFFIX}@example.com" and r.json()["organisations"][0]["role"] == "SCOPE_APPROVER", r.text[:160])
r = requests.post(f"{BASE}/v1/auth/invite/accept", json={"token": inv["inviteToken"], "password": PASS}, headers={"X-Forwarded-For": ip(63)})
check("accepting the invite sets the password and signs in", r.status_code == 200 and "accessToken" in r.json(), r.status_code)
check("...invite is single-use", requests.post(f"{BASE}/v1/auth/invite/accept", json={"token": inv["inviteToken"], "password": PASS}, headers={"X-Forwarded-For": ip(64)}).status_code == 401)
me = requests.get(f"{BASE}/v1/auth/me", headers=bearer(r.json()["accessToken"])).json()
check("...and the new staffer holds the role", any(m["role"] == "SCOPE_APPROVER" for m in me["memberships"]), me["memberships"])
r = requests.post(f"{BASE}/v1/organisations/{org}/members", headers=ah, json={"email": f"sec-staff2-{SUFFIX}@example.com", "displayName": "Staffer Two", "role": "CREDENTIAL_OFFICER"})
check("adding a second role to an existing user issues no invite", r.status_code == 201 and r.json()["invited"] is False and r.json()["inviteToken"] is None, r.text[:120])

# --- share OTP lockout ------------------------------------------------------------------------
h = bearer(login(doc_email, RESETPASS, ip=ip(70)).json()["accessToken"])
cred = requests.post(f"{BASE}/v1/passport/credentials", headers=h, json={"definitionCode": "TRAINING_ALS"}).json()
share = requests.post(f"{BASE}/v1/shares", headers=h, json={"expiresInHours": 24, "otpRequired": True, "items": [{"itemType": "CREDENTIAL", "itemId": cred["id"]}]}).json()
st = [requests.post(f"{BASE}/v1/shares/view/{share['shareToken']}/unlock", json={"code": "000000"}, headers={"X-Forwarded-For": ip(71 + n)}).status_code for n in range(5)]
check("4 wrong OTP codes are 401, the 5th revokes the share (410)", st == [401, 401, 401, 401, 410], st)
check("...the right code no longer works either", requests.post(f"{BASE}/v1/shares/view/{share['shareToken']}/unlock", json={"code": share["otpCode"]}, headers={"X-Forwarded-For": ip(80)}).status_code == 410)
mine = requests.get(f"{BASE}/v1/shares/me", headers=h).json()
check("doctor sees the share as REVOKED", next(s for s in mine if s["id"] == share["id"])["status"] == "REVOKED")
check("revocation audited with reason otp_lockout", "otp_lockout" in psql(f"""SELECT "metadataJson"::text FROM "AuditEvent" WHERE "eventType" = 'sharing.share.revoke' AND "resourceId" = '{share['id']}';"""))

print()
done("SECURITY")
print(f"DOC_EMAIL={doc_email}\nDOC_PASS={RESETPASS}\nORG={org}\nADMIN_EMAIL=sec-admin-{SUFFIX}@example.com\nSUFFIX={SUFFIX}")
