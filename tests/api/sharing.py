"""Sharing suite. See tests/api/lib.py for conventions."""
from lib import *  # noqa: F401,F403

email = f"sh-doc-{SUFFIX}@example.com"
reg = requests.post(f"{BASE}/v1/auth/register", json={"email": email, "password": PASS, "displayName": f"Dr Share {SUFFIX}"}, headers=XFF); reg.raise_for_status()
h = {"Authorization": f"Bearer {reg.json()['accessToken']}"}
cred = requests.post(f"{BASE}/v1/passport/credentials", headers=h, json={"definitionCode": "TRAINING_ALS", "issuer": "Resus Council", "referenceNumber": "ALS-001", "expiryDate": "2027-06-30"}).json()
check("credential created", "id" in cred, cred)

# --- plain share: snapshot ---------------------------------------------------------
share = requests.post(f"{BASE}/v1/shares", headers=h, json={"recipientLabel": "Dr Recipient", "expiresInHours": 48, "otpRequired": False, "items": [{"itemType": "CREDENTIAL", "itemId": cred["id"]}]}).json()
check("share created and the token is returned once", "shareToken" in share, list(share.keys()))
check("snapshot stored at creation", psql(f"""SELECT "snapshotAt" IS NOT NULL AND "snapshotJson" IS NOT NULL FROM "CredentialShare" WHERE id = '{share['id']}';""") == "t")
v = requests.get(f"{BASE}/v1/shares/view/{share['shareToken']}", headers=XFF).json()
check("recipient view carries practitioner name, snapshotAt, expiresAt and the credential", v.get("practitioner", {}).get("displayName") == f"Dr Share {SUFFIX}" and v.get("snapshotAt") and v.get("expiresAt") and v["credentials"][0]["referenceNumber"] == "ALS-001", {k: v.get(k) for k in ("practitioner", "snapshotAt")})
check("no ids leak into the recipient bundle", "id" not in v["credentials"][0] and "practitionerId" not in json.dumps(v))
# mutate the live record after the share was issued
psql(f"""UPDATE "PractitionerCredential" SET "referenceNumber" = 'CHANGED-LATER', "expiryDate" = '2020-01-01' WHERE id = '{cred['id']}';""")
v2 = requests.get(f"{BASE}/v1/shares/view/{share['shareToken']}", headers=XFF).json()
check("a later edit to the record does NOT change what the share shows (frozen snapshot)", v2["credentials"][0]["referenceNumber"] == "ALS-001" and v2["credentials"][0]["expiryDate"].startswith("2027"), v2["credentials"][0])
# PDF
r = requests.get(f"{BASE}/v1/shares/view/{share['shareToken']}/pdf", headers=XFF)
check("plain share: PDF download is 200 application/pdf with an attachment filename", r.status_code == 200 and r.headers.get("Content-Type", "").startswith("application/pdf") and "credential-pack-" in r.headers.get("Content-Disposition", ""), (r.status_code, r.headers.get("Content-Type"), r.headers.get("Content-Disposition")))
check("...body is a real PDF of non-trivial size", r.content[:5] == b"%PDF-" and len(r.content) > 2000 and b"%%EOF" in r.content[-64:], len(r.content))
import tempfile
open(os.path.join(tempfile.gettempdir(), "credential-pack-test.pdf"), "wb").write(r.content)
log = requests.get(f"{BASE}/v1/shares/{share['id']}/access-log", headers=h).json()
check("doctor's access log records OPEN, VIEW and DOWNLOAD", {e["event"] for e in log} >= {"OPEN", "VIEW", "DOWNLOAD"}, sorted({e["event"] for e in log}))

# --- OTP share: PDF needs the viewToken ----------------------------------------------------
otp = requests.post(f"{BASE}/v1/shares", headers=h, json={"recipientLabel": "Locum Agency", "expiresInHours": 24, "otpRequired": True, "items": [{"itemType": "CREDENTIAL", "itemId": cred["id"]}]}).json()
r = requests.get(f"{BASE}/v1/shares/view/{otp['shareToken']}/pdf", headers=XFF)
check("OTP share: PDF without clearing the code is 401", r.status_code == 401, r.status_code)
r = requests.get(f"{BASE}/v1/shares/view/{otp['shareToken']}/pdf?access=not-a-token", headers=XFF)
check("...a bogus access token is 401 too", r.status_code == 401, r.status_code)
u = requests.post(f"{BASE}/v1/shares/view/{otp['shareToken']}/unlock", json={"code": otp["otpCode"]}, headers=XFF).json()
check("unlock returns a viewToken alongside the snapshot", "viewToken" in u and u.get("snapshotAt"), list(u.keys())[:8])
check("OTP snapshot was taken AFTER the record edit, so it shows the changed value (each share freezes its own moment)", u["credentials"][0]["referenceNumber"] == "CHANGED-LATER", u["credentials"][0]["referenceNumber"])
r = requests.get(f"{BASE}/v1/shares/view/{otp['shareToken']}/pdf", params={"access": u["viewToken"]}, headers=XFF)
check("...with the viewToken the PDF downloads", r.status_code == 200 and r.content[:5] == b"%PDF-", r.status_code)
r = requests.get(f"{BASE}/v1/shares/view/{share['shareToken']}/pdf", params={"access": u["viewToken"]}, headers=XFF)
check("a viewToken is bound to its own share (works on the plain share only because that one needs none)", r.status_code == 200)
# bind check: forge by using otp viewToken on a second OTP share
otp2 = requests.post(f"{BASE}/v1/shares", headers=h, json={"expiresInHours": 24, "otpRequired": True, "items": [{"itemType": "CREDENTIAL", "itemId": cred["id"]}]}).json()
r = requests.get(f"{BASE}/v1/shares/view/{otp2['shareToken']}/pdf", params={"access": u["viewToken"]}, headers=XFF)
check("...and is refused on a different OTP share", r.status_code == 401, r.status_code)

# --- legacy share without snapshot falls back to live, labelled ---------------------------
psql(f"""UPDATE "CredentialShare" SET "snapshotJson" = NULL, "snapshotAt" = NULL WHERE id = '{share['id']}';""")
v3 = requests.get(f"{BASE}/v1/shares/view/{share['shareToken']}", headers=XFF).json()
check("pre-snapshot share is served live with snapshotAt null (labelled, not faked)", v3.get("snapshotAt") is None and v3["credentials"][0]["referenceNumber"] == "CHANGED-LATER", (v3.get("snapshotAt"), v3["credentials"][0]["referenceNumber"]))

# --- revoked share: no PDF -----------------------------------------------------------------------
requests.post(f"{BASE}/v1/shares/{otp['id']}/revoke", headers=h).raise_for_status()
r = requests.get(f"{BASE}/v1/shares/view/{otp['shareToken']}/pdf", params={"access": u["viewToken"]}, headers=XFF)
check("revoked share: PDF is 410 even with a valid viewToken", r.status_code == 410, r.status_code)

print()
done("SHARING")
print(f"DOC_EMAIL={email}\nSHARE_TOKEN={share['shareToken']}\nOTP_TOKEN={otp2['shareToken']}\nOTP_CODE={otp2['otpCode']}")
