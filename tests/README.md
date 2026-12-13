# Tests

Two suites, both black-box against a running stack:

| Directory | What | Runner |
|---|---|---|
| `tests/api/` | Python scripts exercising the API over HTTP (and `psql` for fixtures only the database can create) | `npm run test:api` (`python3 tests/api/run.py [suite…]`) |
| `tests/e2e/` | Playwright scripts driving the real doctor-web and hospital-web apps in Chromium | `npm run test:e2e` (`node tests/e2e/run.mjs [suite…]`) |

Every suite provisions its own fixtures with a unique suffix, so suites are independent of each other and of order, and can run against a database that already holds data.

## Running locally

Needs Postgres (docker-compose, or a local cluster), the API on `:8000` and the web apps on `:5173` / `:5174` (`npm run dev:*`, or `vite preview` on the built bundles), `python3` with `requests`, `psql`, and a Chromium for Playwright (`npx playwright install chromium`, or point `PW_CHROMIUM` at an existing binary).

Configuration is by environment with defaults matching docker-compose: `API_URL`, `DOCTOR_URL`, `HOSPITAL_URL`, `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`. The API itself needs `MFA_ENCRYPTION_KEY` set for the sessions suite's MFA checks.

## In CI

`.github/workflows/ci.yml` runs typecheck, build, the API suites against a Postgres service container, then the browser suites against the built bundles served by `vite preview`. `deploy-azure.yml` only runs once CI has passed on `main`.

## Conventions

Each check prints `[OK]`/`[FAIL]` with the label and, on failure, the value it saw; a suite ends with `ALL … CHECKS PASSED` or a failure count and a non-zero exit. Rate-limited endpoints are exercised with distinct `X-Forwarded-For` addresses per suite so that suites do not trip each other's limits (the API trusts the first forwarded hop, as the production ingress sets it).
