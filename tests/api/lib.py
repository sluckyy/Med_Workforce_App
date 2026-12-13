"""Shared helpers for the API suites.

Every suite is a plain script: it provisions its own fixtures (through the
API where a route exists, through psql where only the database can — an
organisation, a membership for the first admin), exercises the behaviour,
and reports with check()/done(). Suites are independent of each other and
of run order; each tags its accounts with a unique SUFFIX.

Configuration is by environment, with defaults that match docker-compose
and the CI workflow:
  API_URL      http://localhost:8000
  PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE  localhost/5432/postgres/devpassword/med_workforce
"""
import base64, hashlib, hmac, json, os, secrets, struct, subprocess, sys, time  # noqa: F401 (re-exported)
from datetime import datetime, timedelta, timezone  # noqa: F401 (re-exported)

import requests  # noqa: F401 (re-exported)

BASE = os.environ.get("API_URL", "http://localhost:8000").rstrip("/")
PASS = "correct-horse-battery"
SUFFIX = int(time.time() * 1000) % 10_000_000_000
NOW = datetime.now(timezone.utc)
# Per-run source address, so suites running back to back from one machine
# don't trip the API's per-IP limits for each other (the API trusts the
# first X-Forwarded-For hop, as the ingress sets it in production).
XFF = {"X-Forwarded-For": f"10.{(SUFFIX // 250) % 250}.{SUFFIX % 250}.{(SUFFIX // 7) % 250}"}

_PG_ENV = {
    "PGHOST": os.environ.get("PGHOST", "localhost"),
    "PGPORT": os.environ.get("PGPORT", "5432"),
    "PGUSER": os.environ.get("PGUSER", "postgres"),
    "PGPASSWORD": os.environ.get("PGPASSWORD", "devpassword"),
    "PGDATABASE": os.environ.get("PGDATABASE", "med_workforce"),
    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
}

_failures = 0


def check(label, cond, extra=""):
    global _failures
    if not cond:
        _failures += 1
    print(f"[{'OK' if cond else 'FAIL'}] {label} {extra}")


def done(name):
    print()
    if _failures:
        print(f"{_failures} check(s) FAILED")
        sys.exit(1)
    print(f"ALL {name} CHECKS PASSED")


def psql(sql):
    r = subprocess.run(["psql", "-tAc", sql], env=_PG_ENV, capture_output=True, text=True)
    if r.returncode != 0:
        print("psql error:", r.stderr)
        sys.exit(1)
    lines = [l for l in r.stdout.strip().splitlines() if l and not l.startswith(("INSERT ", "UPDATE", "DELETE"))]
    return lines[-1].strip() if lines else ""


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def register(email, name, ip=None):
    h = {"X-Forwarded-For": ip} if ip else XFF
    r = requests.post(f"{BASE}/v1/auth/register", json={"email": email, "password": PASS, "displayName": name, "sessionTransport": "body"}, headers=h)
    r.raise_for_status()
    return r.json()


def login(email, pw=PASS, ip=None):
    # Body transport: suites inspect refresh tokens directly (modules/identity/session.ts).
    h = {"X-Forwarded-For": ip} if ip else XFF
    return requests.post(f"{BASE}/v1/auth/login", json={"email": email, "password": pw, "sessionTransport": "body"}, headers=h)


def auth(email):
    r = login(email)
    r.raise_for_status()
    return {"Authorization": f"Bearer {r.json()['accessToken']}"}


def bearer(tok):
    return {"Authorization": f"Bearer {tok}"}


def accept_invite(r):
    # Staff provisioning issues an invite link instead of a temporary password;
    # the fixture accepts it with the shared test password.
    r.raise_for_status()
    requests.post(f"{BASE}/v1/auth/invite/accept", json={"token": r.json()["inviteToken"], "password": PASS}, headers=XFF).raise_for_status()


def make_org(name, org_type="HOSPITAL"):
    return psql(f"INSERT INTO \"Organisation\" (id, type, name, status, \"createdAt\") VALUES (gen_random_uuid()::text, '{org_type}', '{name}', 'ACTIVE', now()) RETURNING id;")


def make_facility(org, code, name):
    return psql(f"INSERT INTO \"Facility\" (id, \"organisationId\", code, name) VALUES (gen_random_uuid()::text, '{org}', '{code}', '{name}') RETURNING id;")


def make_admin(email, org):
    # The first PLATFORM_SECURITY_ADMIN has to be bootstrapped below the API.
    user = register(email, "Admin")
    psql(f"INSERT INTO \"OrganisationMembership\" (id, \"userId\", \"organisationId\", role, status, \"createdAt\") VALUES (gen_random_uuid()::text, '{user['user']['id']}', '{org}', 'PLATFORM_SECURITY_ADMIN', 'ACTIVE', now());")
    return auth(email)


def invite_staff(admin_headers, org, email, role, display_name=None):
    accept_invite(requests.post(f"{BASE}/v1/organisations/{org}/members", headers=admin_headers, json={"email": email, "displayName": display_name or role, "role": role}))
    return auth(email)
