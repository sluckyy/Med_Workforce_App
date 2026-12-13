"""Session suite. See tests/api/lib.py for conventions."""
from lib import *  # noqa: F401,F403

def cookie_of(r):
    for c in r.raw.headers.getlist("Set-Cookie") if hasattr(r.raw.headers, "getlist") else [r.headers.get("Set-Cookie", "")]:
        if c.startswith("mwp_refresh="): return c
    return ""
def cookie_value(c): return c.split(";")[0].split("=", 1)[1]

email = f"ss-doc-{SUFFIX}@example.com"
# --- browser transport (default): cookie, no refresh token in the body ----
r = requests.post(f"{BASE}/v1/auth/register", json={"email": email, "password": PASS, "displayName": "Dr Session"}, headers=XFF)
c = cookie_of(r)
check("register (default transport) sets the refresh cookie", r.status_code == 201 and c.startswith("mwp_refresh="), c[:40])
check("...cookie is HttpOnly, Secure, SameSite=None, Path=/v1/auth", all(a in c for a in ("HttpOnly", "Secure", "SameSite=None", "Path=/v1/auth")), c)
check("...and the body carries the access token but NOT the refresh token", "accessToken" in r.json() and "refreshToken" not in r.json(), list(r.json().keys()))
access = r.json()["accessToken"]
cookie = cookie_value(c)
r = requests.post(f"{BASE}/v1/auth/refresh", json={}, headers={**XFF, "Cookie": f"mwp_refresh={cookie}"})
check("cookie refresh WITHOUT X-Requested-With is refused (403, CSRF)", r.status_code == 403, (r.status_code, r.text[:60]))
r = requests.post(f"{BASE}/v1/auth/refresh", json={}, headers={**XFF, "Cookie": f"mwp_refresh={cookie}", "X-Requested-With": "fetch"})
c2 = cookie_of(r)
check("cookie refresh WITH the header rotates the cookie and returns only an access token", r.status_code == 200 and "accessToken" in r.json() and "refreshToken" not in r.json() and c2 and cookie_value(c2) != cookie, (r.status_code, list(r.json().keys()) if r.status_code == 200 else r.text[:60]))
r = requests.post(f"{BASE}/v1/auth/refresh", json={}, headers={**XFF, "Cookie": f"mwp_refresh={cookie}", "X-Requested-With": "fetch"})
check("the old cookie value is now reuse → 401 and the family is revoked", r.status_code == 401)
r = requests.post(f"{BASE}/v1/auth/refresh", json={}, headers={**XFF, "Cookie": f"mwp_refresh={cookie_value(c2)}", "X-Requested-With": "fetch"})
check("...so the rotated cookie is dead too", r.status_code == 401)
r = requests.post(f"{BASE}/v1/auth/refresh", json={}, headers={**XFF, "X-Requested-With": "fetch"})
check("no cookie and no body token: 401", r.status_code == 401)
# logout clears the cookie
r = requests.post(f"{BASE}/v1/auth/login", json={"email": email, "password": PASS}, headers=XFF)
cookie = cookie_value(cookie_of(r)); access = r.json()["accessToken"]
r = requests.post(f"{BASE}/v1/auth/logout", json={}, headers={**XFF, "Authorization": f"Bearer {access}", "Cookie": f"mwp_refresh={cookie}"})
cl = cookie_of(r)
check("logout (cookie transport) is 204 and clears the cookie", r.status_code == 204 and cl and ("Max-Age=0" in cl or "Expires=Thu, 01 Jan 1970" in cl), (r.status_code, cl[:80]))
check("...and the cookie's token is revoked with reason logout", psql(f"""SELECT "revokedReason" FROM "RefreshToken" WHERE "tokenHash" = encode(sha256('{cookie}'::bytea), 'hex');""") == "logout")

# --- body transport (non-browser clients) ---------------------------------
r = requests.post(f"{BASE}/v1/auth/login", json={"email": email, "password": PASS, "sessionTransport": "body"}, headers=XFF)
check("sessionTransport=body: refresh token in the body, no cookie set", r.status_code == 200 and "refreshToken" in r.json() and not cookie_of(r), (list(r.json().keys()), cookie_of(r)[:30]))
rt = r.json()["refreshToken"]
r = requests.post(f"{BASE}/v1/auth/refresh", json={"refreshToken": rt}, headers=XFF)
check("body refresh needs no CSRF header and returns both tokens", r.status_code == 200 and "refreshToken" in r.json() and not cookie_of(r), (r.status_code, list(r.json().keys()) if r.status_code == 200 else r.text[:60]))

# --- MFA secret encrypted at rest ------------------------------------------
# TOTP per RFC 6238 (SHA1, 30s, 6 digits), secret as base32 (otplib's format)
def totp(secret_b32, t=None):
    key = base64.b32decode(secret_b32.upper() + "=" * (-len(secret_b32) % 8))
    counter = int((t or time.time()) // 30)
    h = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    o = h[-1] & 0x0F
    return str((struct.unpack(">I", h[o:o + 4])[0] & 0x7FFFFFFF) % 1_000_000).zfill(6)
H = {**XFF, "Authorization": f"Bearer {access}"}
r = requests.post(f"{BASE}/v1/auth/mfa/enroll", headers=H)
check("MFA enrol works with the key configured", r.status_code == 200 and "secret" in r.json(), r.text[:80])
secret = r.json()["secret"]
stored = psql(f"""SELECT "mfaSecret" FROM "User" WHERE email = '{email}';""")
check("the stored secret is ciphertext (enc:v1:…), not the plaintext", stored.startswith("enc:v1:") and secret not in stored, stored[:24])
r = requests.post(f"{BASE}/v1/auth/mfa/confirm", headers=H, json={"code": totp(secret)})
check("confirming with a live TOTP against the encrypted secret works", r.status_code == 200 and len(r.json().get("backupCodes", [])) == 8, r.text[:100])
r = requests.post(f"{BASE}/v1/auth/login", json={"email": email, "password": PASS}, headers=XFF)
check("login now returns an MFA challenge", r.json().get("mfaRequired") is True)
r = requests.post(f"{BASE}/v1/auth/mfa/login", json={"mfaChallengeToken": r.json()["mfaChallengeToken"], "code": totp(secret)}, headers=XFF)
check("MFA login with a live code succeeds and sets the refresh cookie", r.status_code == 200 and cookie_of(r).startswith("mwp_refresh="), (r.status_code, r.text[:80]))
access = r.json()["accessToken"]
# legacy plaintext secret: written directly, must still verify and get re-encrypted on use
psql(f"""UPDATE "User" SET "mfaSecret" = '{secret}' WHERE email = '{email}';""")
r = requests.post(f"{BASE}/v1/auth/login", json={"email": email, "password": PASS}, headers=XFF)
r = requests.post(f"{BASE}/v1/auth/mfa/login", json={"mfaChallengeToken": r.json()["mfaChallengeToken"], "code": totp(secret)}, headers=XFF)
stored = psql(f"""SELECT "mfaSecret" FROM "User" WHERE email = '{email}';""")
check("a legacy plaintext secret still verifies and is re-encrypted on that login", r.status_code == 200 and stored.startswith("enc:v1:"), (r.status_code, stored[:24]))
r = requests.post(f"{BASE}/v1/auth/mfa/disable", headers={**XFF, "Authorization": f"Bearer {r.json()['accessToken']}"}, json={"code": totp(secret)})
check("disable with a live code against the encrypted secret", r.status_code == 204, r.status_code)

print()
done("SESSION")
print(f"DOC_EMAIL={email}")
