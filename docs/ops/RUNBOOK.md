# Operations runbook

What is in place for the pilot deployment, where to look when something goes wrong, and the steps that have been exercised.

## Topology

Three Azure Container Apps (`medwfpilot-api`, `medwfpilot-doctor`, `medwfpilot-hospital`) in single-revision mode behind the environment's ingress, an Azure Database for PostgreSQL flexible server (`medwfpilot-pg-…`, Burstable B1ms, 32 GB), a storage account for evidence, Azure Communication Services for email, and a Log Analytics workspace (`medwfpilot-logs`, 30-day retention) receiving container logs. Everything is declared in `infra/azure/main.bicep`.

## Alerts

`infra/azure/main.bicep` declares an action group (`medwf-alerts`) and metric alerts:

| Alert | Fires when | Severity |
|---|---|---|
| `medwf-{api,doctor,hospital}-5xx` | more than 10 HTTP 5xx responses from that app in 5 minutes | 2 |
| `medwf-{api,doctor,hospital}-restarts` | container restarts above 2 in 15 minutes (crash loop, failing probe) | 1 |
| `medwf-pg-cpu` | database CPU above 90% for 15 minutes | 2 |
| `medwf-pg-storage` | database storage above 85% over an hour | 1 |

The action group is created **without a receiver** unless the `alertEmail` parameter is set; alerts still appear under Monitor → Alerts in the portal. To receive them by email:

```sh
az monitor action-group update -g med_wf_aus -n medwf-alerts --add-action email ops <address>
```

Where to look first: Container Apps → the app → Log stream, or in Log Analytics `ContainerAppConsoleLogs_CL | where ContainerAppName_s == "medwfpilot-api" | order by TimeGenerated desc`. The API logs one JSON line per request with status and response time, and `level 50` lines for errors.

## Database backups and restore

Automated backups with **14 days** of point-in-time restore (`backupRetentionDays: 14`; was 7). Geo-redundant backup is off (single-region pilot).

Restore is to a **new** server, never in place. Exercised procedure:

```sh
# 1. restore to a throwaway server at a point in time (UTC)
az postgres flexible-server restore -g med_wf_aus --name medwfpilot-pg-restoretest \
  --source-server medwfpilot-pg-<suffix> --restore-time 2026-12-13T00:50:00Z
# 2. let Azure services reach it (same rule the primary has), then verify
az postgres flexible-server firewall-rule create -g med_wf_aus -n medwfpilot-pg-restoretest \
  -r AllowAzure --start-ip-address 0.0.0.0 --end-ip-address 0.0.0.0
psql "host=medwfpilot-pg-restoretest.postgres.database.azure.com dbname=med_workforce user=<admin> sslmode=require" \
  -c 'select count(*) from "User"; select max("occurredAt") from "AuditEvent";'
# 3. to fail over: point the API's database-url secret at the restored server and roll a revision
az containerapp secret set -n medwfpilot-api -g med_wf_aus --secrets database-url='postgresql://…restoretest…'
az containerapp update -n medwfpilot-api -g med_wf_aus --revision-suffix restore$(date +%s)
# 4. delete the throwaway server once done
az postgres flexible-server delete -g med_wf_aus -n medwfpilot-pg-restoretest --yes
```

The admin password is the one in the API's `database-url` secret. A B1ms restore takes roughly 10–15 minutes.

## Outbound email

Every email the platform tries to send is a row in `OutboundEmail` (`modules/notifications/queue.ts`). A failed send is retried by the API's in-process worker (one tick a minute, across replicas safely) after 1 minute, 5 minutes, 30 minutes, 2 hours and 12 hours; after the sixth failure the row is `DEAD`. A decision not to send (no recipient, practitioner opted out, no provider configured) is `SKIPPED` and not retried.

A `PLATFORM_SECURITY_ADMIN` can:

- `GET /v1/admin/outbound-email` — dead and retrying rows (`?status=DEAD|RETRYING|SKIPPED|SENT` to filter), with recipient, subject, attempts and last error, never the body;
- `POST /v1/admin/outbound-email/{id}/retry` — re-queue a dead row for an immediate attempt;
- `POST /v1/admin/outbound-email/process-due` — run a worker tick now.

Notifications are never load-bearing: every flow that sends a link also returns it once to the staff member who triggered it, so a dead email means "send the link yourself", not a stuck workflow.

## Rate limits

Per-IP limits on the credential-bearing routes are counted in the `RateLimitBucket` table (`modules/identity/rate-limit-store.ts`), so they hold across API replicas. A database error on the counter lets the request through (`skipOnError`); the per-account lockout still applies. Expired buckets are swept by the email worker's tick.

## Secrets held by the API container app

`database-url`, `jwt-secret-key`, `mfa-encryption-key`, `acs-connection-string`, `storage-connection-string`, `demo-seed-password`. Rotating `mfa-encryption-key` requires re-encrypting every stored TOTP secret under the new key (not automated). Rotating `jwt-secret-key` signs every user out.

## Deploy

`.github/workflows/ci.yml` runs on every pull request and push to `main`; `deploy-azure.yml` runs after CI passes on `main` and needs the `AZURE_CREDENTIALS` repository secret. Until that secret exists, deploy by hand: `az acr build` the three images and `az containerapp update` each app with a fresh `--revision-suffix` (single-revision mode makes the new revision the only active one once it is healthy).
