// Medical Workforce Passport & Exchange - Azure Container Apps deployment
//
// Deploys (resource-group scope):
//   - Log Analytics workspace + Container Apps environment
//   - Azure Container Registry (images are pushed by the GitHub Actions workflow)
//   - Azure Database for PostgreSQL Flexible Server (+ database)
//   - Three container apps: api (public), doctor-web (public), hospital-web (public)
//
// This is a pilot/co-design deployment, not a production one — see
// docs/addendum/v0.3-addendum.md §6 (adaptive, risk-triggered governance).
// A Storage Account + private blob container hold credential evidence
// uploads (docs/spec/01-technical-architecture-data-model-v0.2.docx §32);
// the API reaches it via a connection string secret and generates
// short-lived SAS URLs for download rather than proxying file bytes.
//
// Deploy with (the two secure params are never stored on disk — see
// infra/azure/main.bicepparam for why they are deliberately left unset there):
//   az deployment group create -g <rg> -f infra/azure/main.bicep -p infra/azure/main.bicepparam \
//     --parameters postgresAdminPassword=<...> jwtSecretKey=<...>
// In CI, .github/workflows/provision-azure.yml passes every parameter
// directly from GitHub secrets instead of using the .bicepparam file.

targetScope = 'resourceGroup'

@description('Short name used as a prefix for all resources (lowercase letters/numbers).')
@minLength(3)
@maxLength(12)
param namePrefix string = 'medwf'

@description('Deployment environment label (pilot, staging, prod).')
param environmentName string = 'pilot'

param location string = resourceGroup().location

@description('PostgreSQL administrator login.')
param postgresAdminLogin string = 'medworkforceadmin'

@secure()
@description('PostgreSQL administrator password.')
param postgresAdminPassword string

@secure()
@description('JWT signing secret (>= 32 random characters).')
param jwtSecretKey string

@secure()
@description('32-byte hex key for TOTP secrets at rest (modules/identity/mfa-crypto). Generate with: openssl rand -hex 32')
param mfaEncryptionKey string

@description('Email address that receives platform alerts (5xx rate, container restarts, database pressure). Empty creates the action group with no receivers.')
param alertEmail string = ''

@description('Container image for the API. Set by the deploy workflow; defaults to a placeholder for first deployment.')
param apiImage string = 'mcr.microsoft.com/k8se/quickstart:latest'

@description('Container image for the doctor-facing web app. Set by the deploy workflow; defaults to a placeholder for first deployment.')
param doctorWebImage string = 'mcr.microsoft.com/k8se/quickstart:latest'

@description('Container image for the hospital-facing web app. Set by the deploy workflow; defaults to a placeholder for first deployment.')
param hospitalWebImage string = 'mcr.microsoft.com/k8se/quickstart:latest'

@description('PostgreSQL SKU name.')
param postgresSkuName string = 'Standard_B1ms'

@description('PostgreSQL SKU tier.')
@allowed(['Burstable', 'GeneralPurpose', 'MemoryOptimized'])
param postgresSkuTier string = 'Burstable'

var suffix = toLower('${namePrefix}${environmentName}')
var uniq = uniqueString(resourceGroup().id, suffix)
var acrName = toLower(replace('${suffix}acr${uniq}', '-', ''))
var postgresServerName = '${suffix}-pg-${uniq}'
var databaseName = 'med_workforce'
// Storage account names are globally unique, 3-24 chars, lowercase
// alphanumeric only (no hyphens) — stricter than ACR's naming rules, so
// the un-truncated '${suffix}sa${uniq}' (25 chars with the default
// namePrefix) doesn't fit and has to be clipped.
var storageAccountName = toLower(substring(replace('${suffix}sa${uniq}', '-', ''), 0, 24))
var evidenceContainerName = 'evidence'
var usePlaceholderImages = apiImage == 'mcr.microsoft.com/k8se/quickstart:latest'

// ---------------------------------------------------------------------------
// Logging + Container Apps environment
// ---------------------------------------------------------------------------
resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${suffix}-logs'
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
  }
}

resource containerEnv 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${suffix}-env'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Container registry
// ---------------------------------------------------------------------------
resource acr 'Microsoft.ContainerRegistry/registries@2023-11-01-preview' = {
  name: acrName
  location: location
  sku: { name: 'Basic' }
  properties: {
    adminUserEnabled: true
  }
}

// ---------------------------------------------------------------------------
// Blob storage for credential evidence uploads
// ---------------------------------------------------------------------------
resource storageAccount 'Microsoft.Storage/storageAccounts@2023-01-01' = {
  name: storageAccountName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    supportsHttpsTrafficOnly: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-01-01' = {
  parent: storageAccount
  name: 'default'
}

// No public access — the API is the only reader/writer. Downloads go
// through a short-lived SAS URL the API generates per request (see
// services/api/src/modules/passport/storage.ts) rather than a public or
// container-level anonymous read policy.
resource evidenceContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-01-01' = {
  parent: blobService
  name: evidenceContainerName
  properties: {
    publicAccess: 'None'
  }
}

// ---------------------------------------------------------------------------
// PostgreSQL Flexible Server
// ---------------------------------------------------------------------------
resource postgres 'Microsoft.DBforPostgreSQL/flexibleServers@2023-12-01-preview' = {
  name: postgresServerName
  location: location
  sku: {
    name: postgresSkuName
    tier: postgresSkuTier
  }
  properties: {
    version: '16'
    administratorLogin: postgresAdminLogin
    administratorLoginPassword: postgresAdminPassword
    storage: { storageSizeGB: 32 }
    backup: {
      // 14 days of point-in-time restore. The restore path is exercised in
      // docs/ops/RUNBOOK.md (restore to a throwaway server, verify, delete).
      backupRetentionDays: 14
      geoRedundantBackup: 'Disabled'
    }
    highAvailability: { mode: 'Disabled' }
    authConfig: {
      passwordAuth: 'Enabled'
      activeDirectoryAuth: 'Disabled'
    }
  }
}

resource postgresDb 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2023-12-01-preview' = {
  parent: postgres
  name: databaseName
  properties: {
    charset: 'UTF8'
    collation: 'en_US.utf8'
  }
}

// Allow Azure services (Container Apps outbound) to reach the server. For a
// hardened setup put the environment in a VNet and use private access
// instead — see docs/addendum/v0.3-addendum.md §5 (legal/privacy review
// trigger before any real practitioner data is used).
resource postgresFirewallAzure 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2023-12-01-preview' = {
  parent: postgres
  name: 'AllowAllAzureServices'
  properties: {
    startIpAddress: '0.0.0.0'
    endIpAddress: '0.0.0.0'
  }
}

// ---------------------------------------------------------------------------
// Shared configuration
// ---------------------------------------------------------------------------
var databaseUrl = 'postgresql://${postgresAdminLogin}:${uriComponent(postgresAdminPassword)}@${postgres.properties.fullyQualifiedDomainName}:5432/${databaseName}?sslmode=require'
var storageConnectionString = 'DefaultEndpointsProtocol=https;AccountName=${storageAccount.name};AccountKey=${storageAccount.listKeys().keys[0].value};EndpointSuffix=core.windows.net'

var apiFqdn = '${suffix}-api.${containerEnv.properties.defaultDomain}'
var doctorWebFqdn = '${suffix}-doctor.${containerEnv.properties.defaultDomain}'
var hospitalWebFqdn = '${suffix}-hospital.${containerEnv.properties.defaultDomain}'
var apiUrl = 'https://${apiFqdn}'
var doctorWebUrl = 'https://${doctorWebFqdn}'
var hospitalWebUrl = 'https://${hospitalWebFqdn}'

// ---------------------------------------------------------------------------
// Email (Azure Communication Services). An Azure-managed sender domain means
// no DNS work; the trade-off is a DoNotReply@<guid>.azurecomm.net sender,
// which is fine for a pilot and swappable for a custom domain later.
// ---------------------------------------------------------------------------
resource emailService 'Microsoft.Communication/emailServices@2023-04-01' = {
  name: '${suffix}-email'
  location: 'global'
  properties: { dataLocation: 'Australia' }
}

resource emailDomain 'Microsoft.Communication/emailServices/domains@2023-04-01' = {
  parent: emailService
  name: 'AzureManagedDomain'
  location: 'global'
  properties: { domainManagement: 'AzureManaged' }
}

resource communicationService 'Microsoft.Communication/communicationServices@2023-04-01' = {
  name: '${suffix}-acs'
  location: 'global'
  properties: {
    dataLocation: 'Australia'
    linkedDomains: [emailDomain.id]
  }
}

var apiSecrets = [
  { name: 'database-url', value: databaseUrl }
  { name: 'jwt-secret-key', value: jwtSecretKey }
  { name: 'mfa-encryption-key', value: mfaEncryptionKey }
  { name: 'acr-password', value: acr.listCredentials().passwords[0].value }
  { name: 'storage-connection-string', value: storageConnectionString }
  { name: 'acs-connection-string', value: communicationService.listKeys().primaryConnectionString }
]

var apiEnv = [
  { name: 'DATABASE_URL', secretRef: 'database-url' }
  { name: 'JWT_SECRET_KEY', secretRef: 'jwt-secret-key' }
  { name: 'MFA_ENCRYPTION_KEY', secretRef: 'mfa-encryption-key' }
  { name: 'CORS_ALLOWED_ORIGINS', value: '${doctorWebUrl},${hospitalWebUrl}' }
  { name: 'AZURE_STORAGE_CONNECTION_STRING', secretRef: 'storage-connection-string' }
  { name: 'EVIDENCE_CONTAINER_NAME', value: evidenceContainerName }
  { name: 'DOCTOR_WEB_URL', value: doctorWebUrl }
  { name: 'HOSPITAL_WEB_URL', value: hospitalWebUrl }
  { name: 'ACS_CONNECTION_STRING', secretRef: 'acs-connection-string' }
  { name: 'EMAIL_SENDER', value: 'DoNotReply@${emailDomain.properties.mailFromSenderDomain}' }
]

var registries = usePlaceholderImages ? [] : [
  {
    server: acr.properties.loginServer
    username: acr.name
    passwordSecretRef: 'acr-password'
  }
]

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
resource apiApp 'Microsoft.App/containerApps@2024-03-01' = {
  name: '${suffix}-api'
  location: location
  properties: {
    managedEnvironmentId: containerEnv.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: usePlaceholderImages ? 80 : 8000
        transport: 'auto'
        allowInsecure: false
      }
      secrets: apiSecrets
      registries: registries
    }
    template: {
      containers: [
        {
          name: 'api'
          image: apiImage
          env: apiEnv
          // Bumped from 0.5 vCPU / 1Gi for the ClamAV daemon this
          // container now also runs (services/api/docker/{clamd.conf,
          // start.sh}) — clamd alone holds its signature database at
          // ~1GB RSS once loaded, which didn't fit in the old allowance
          // alongside Node.
          resources: {
            cpu: json('1.0')
            memory: '2Gi'
          }
          probes: usePlaceholderImages ? [] : [
            {
              type: 'Liveness'
              httpGet: { path: '/health', port: 8000 }
              initialDelaySeconds: 20
              periodSeconds: 30
            }
            {
              type: 'Readiness'
              httpGet: { path: '/health/ready', port: 8000 }
              initialDelaySeconds: 10
              periodSeconds: 10
            }
          ]
        }
      ]
      scale: {
        minReplicas: 1
        maxReplicas: 3
        rules: [
          {
            name: 'http'
            http: { metadata: { concurrentRequests: '50' } }
          }
        ]
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Doctor-facing web app (static SPA)
// ---------------------------------------------------------------------------
resource doctorWebApp 'Microsoft.App/containerApps@2024-03-01' = {
  name: '${suffix}-doctor'
  location: location
  properties: {
    managedEnvironmentId: containerEnv.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 80
        transport: 'auto'
        allowInsecure: false
      }
      secrets: [
        { name: 'acr-password', value: acr.listCredentials().passwords[0].value }
      ]
      registries: registries
    }
    template: {
      containers: [
        {
          name: 'doctor-web'
          image: doctorWebImage
          env: [
            { name: 'API_BASE_URL', value: apiUrl }
          ]
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
        }
      ]
      scale: {
        minReplicas: 1
        maxReplicas: 2
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Hospital/workforce-facing web app (static SPA)
// ---------------------------------------------------------------------------
resource hospitalWebApp 'Microsoft.App/containerApps@2024-03-01' = {
  name: '${suffix}-hospital'
  location: location
  properties: {
    managedEnvironmentId: containerEnv.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 80
        transport: 'auto'
        allowInsecure: false
      }
      secrets: [
        { name: 'acr-password', value: acr.listCredentials().passwords[0].value }
      ]
      registries: registries
    }
    template: {
      containers: [
        {
          name: 'hospital-web'
          image: hospitalWebImage
          env: [
            { name: 'API_BASE_URL', value: apiUrl }
            { name: 'DOCTOR_WEB_URL', value: doctorWebUrl }
          ]
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
        }
      ]
      scale: {
        minReplicas: 1
        maxReplicas: 2
      }
    }
  }
}

output acrLoginServer string = acr.properties.loginServer
output acrName string = acr.name
output containerAppsEnvironment string = containerEnv.name
output apiAppName string = apiApp.name
output doctorWebAppName string = doctorWebApp.name
output hospitalWebAppName string = hospitalWebApp.name
output apiUrl string = 'https://${apiApp.properties.configuration.ingress.fqdn}'
output doctorWebUrl string = 'https://${doctorWebApp.properties.configuration.ingress.fqdn}'
output hospitalWebUrl string = 'https://${hospitalWebApp.properties.configuration.ingress.fqdn}'
output postgresServer string = postgres.properties.fullyQualifiedDomainName
output storageAccountName string = storageAccount.name
output evidenceContainerName string = evidenceContainerName

// ---------------------------------------------------------------------------
// Alerting. One action group; metric alerts per container app on 5xx
// responses and restarts, and on the database for CPU and storage. Thresholds
// are pilot-scale: loud enough to notice a broken revision within minutes,
// quiet on a single failed request.
// ---------------------------------------------------------------------------
resource alertActionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: '${namePrefix}-alerts'
  location: 'global'
  properties: {
    groupShortName: 'medwf'
    enabled: true
    emailReceivers: empty(alertEmail) ? [] : [
      {
        name: 'ops'
        emailAddress: alertEmail
        useCommonAlertSchema: true
      }
    ]
  }
}

var alertedApps = [
  { name: 'api', id: apiApp.id }
  { name: 'doctor', id: doctorWebApp.id }
  { name: 'hospital', id: hospitalWebApp.id }
]

resource http5xxAlerts 'Microsoft.Insights/metricAlerts@2018-03-01' = [for app in alertedApps: {
  name: '${namePrefix}-${app.name}-5xx'
  location: 'global'
  properties: {
    description: 'More than 10 HTTP 5xx responses from ${app.name} in 5 minutes'
    severity: 2
    enabled: true
    scopes: [app.id]
    evaluationFrequency: 'PT1M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'Http5xx'
          metricNamespace: 'Microsoft.App/containerApps'
          metricName: 'Requests'
          dimensions: [{ name: 'statusCodeCategory', operator: 'Include', values: ['5xx'] }]
          operator: 'GreaterThan'
          threshold: 10
          timeAggregation: 'Total'
        }
      ]
    }
    actions: [{ actionGroupId: alertActionGroup.id }]
  }
}]

resource restartAlerts 'Microsoft.Insights/metricAlerts@2018-03-01' = [for app in alertedApps: {
  name: '${namePrefix}-${app.name}-restarts'
  location: 'global'
  properties: {
    description: 'Container restarts on ${app.name} (crash loop or failing health probe)'
    severity: 1
    enabled: true
    scopes: [app.id]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'Restarts'
          metricNamespace: 'Microsoft.App/containerApps'
          metricName: 'RestartCount'
          operator: 'GreaterThan'
          threshold: 2
          timeAggregation: 'Maximum'
        }
      ]
    }
    actions: [{ actionGroupId: alertActionGroup.id }]
  }
}]

resource postgresCpuAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: '${namePrefix}-pg-cpu'
  location: 'global'
  properties: {
    description: 'Database CPU above 90% for 15 minutes'
    severity: 2
    enabled: true
    scopes: [postgres.id]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [{ name: 'Cpu', metricNamespace: 'Microsoft.DBforPostgreSQL/flexibleServers', metricName: 'cpu_percent', operator: 'GreaterThan', threshold: 90, timeAggregation: 'Average' }]
    }
    actions: [{ actionGroupId: alertActionGroup.id }]
  }
}

resource postgresStorageAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: '${namePrefix}-pg-storage'
  location: 'global'
  properties: {
    description: 'Database storage above 85% — grow the disk before writes stop'
    severity: 1
    enabled: true
    scopes: [postgres.id]
    evaluationFrequency: 'PT15M'
    windowSize: 'PT1H'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [{ name: 'Storage', metricNamespace: 'Microsoft.DBforPostgreSQL/flexibleServers', metricName: 'storage_percent', operator: 'GreaterThan', threshold: 85, timeAggregation: 'Average' }]
    }
    actions: [{ actionGroupId: alertActionGroup.id }]
  }
}

