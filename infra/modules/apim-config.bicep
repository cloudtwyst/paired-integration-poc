// Configuration of the single non-prod APIM.
//
// One API, one path, one host. The environment is selected by the caller's subscription key:
//   key "mulesoft-qa"  -> product "qa"  -> product policy: primary QA,  mirror QA2
//   key "mulesoft-uat" -> product "uat" -> product policy: primary UAT, mirror UAT2
// A key that is not in an environment product is rejected by the API policy (fail closed).

param apimName string
param apiPath string
param openApiSpec string
param apiPolicyXml string
param keyVaultName string
param appInsightsId string
param appInsightsConnectionString string

@description('[{ name: "qa", label: "QA", paired: "qa2", primaryBackendUrl, pairedBaseUrl, policyXml }]')
param environments array

resource apim 'Microsoft.ApiManagement/service@2023-05-01-preview' existing = {
  name: apimName
}

resource kv 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

// Key Vault-backed named value: APIM reads the secret with its managed identity.
resource funcKey 'Microsoft.ApiManagement/service/namedValues@2023-05-01-preview' = {
  parent: apim
  name: 'mock-func-key'
  properties: {
    displayName: 'mock-func-key'
    secret: true
    keyVault: {
      secretIdentifier: '${kv.properties.vaultUri}secrets/mock-func-key'
    }
  }
}

resource logger 'Microsoft.ApiManagement/service/loggers@2023-05-01-preview' = {
  parent: apim
  name: 'appinsights'
  properties: {
    loggerType: 'applicationInsights'
    resourceId: appInsightsId
    credentials: { connectionString: appInsightsConnectionString }
  }
}

resource diag 'Microsoft.ApiManagement/service/diagnostics@2023-05-01-preview' = {
  parent: apim
  name: 'applicationinsights'
  properties: {
    loggerId: logger.id
    alwaysLog: 'allErrors'
    logClientIp: false
    httpCorrelationProtocol: 'W3C'
    verbosity: 'information'
    sampling: { samplingType: 'fixed', percentage: 100 }
    // Correlation header only. No bodies, no Authorization / subscription-key headers.
    frontend: {
      request: { headers: ['x-correlation-id'], body: { bytes: 0 } }
      response: { headers: ['x-correlation-id'], body: { bytes: 0 } }
    }
    backend: {
      request: { headers: ['x-correlation-id'], body: { bytes: 0 } }
      response: { headers: [], body: { bytes: 0 } }
    }
  }
}

resource api 'Microsoft.ApiManagement/service/apis@2023-05-01-preview' = {
  parent: apim
  name: 'sample-integration'
  properties: {
    displayName: 'Sample Integration API'
    path: apiPath
    protocols: ['https']
    subscriptionRequired: true
    apiType: 'http'
    format: 'openapi'
    value: openApiSpec
  }
}

resource apiPolicy 'Microsoft.ApiManagement/service/apis/policies@2023-05-01-preview' = {
  parent: api
  name: 'policy'
  properties: {
    format: 'rawxml'
    value: apiPolicyXml
  }
}

resource pairedUrl 'Microsoft.ApiManagement/service/namedValues@2023-05-01-preview' = [
  for e in environments: {
    parent: apim
    name: '${e.paired}-base-url'
    properties: {
      displayName: '${e.paired}-base-url'
      secret: false
      value: e.pairedBaseUrl
    }
  }
]

resource primary 'Microsoft.ApiManagement/service/backends@2023-05-01-preview' = [
  for e in environments: {
    parent: apim
    name: '${e.name}-primary'
    properties: {
      description: 'Authoritative ${e.label} backend (synchronous)'
      protocol: 'http'
      url: e.primaryBackendUrl
      credentials: {
        header: { 'x-functions-key': ['{{mock-func-key}}'] }
      }
      tls: { validateCertificateChain: true, validateCertificateName: true }
    }
    dependsOn: [funcKey]
  }
]

resource product 'Microsoft.ApiManagement/service/products@2023-05-01-preview' = [
  for e in environments: {
    parent: apim
    name: e.name
    properties: {
      displayName: 'Non-prod ${e.label}'
      description: 'Callers in the ${e.label} environment. Primary ${e.label}, mirrored to ${toUpper(e.paired)}.'
      subscriptionRequired: true
      approvalRequired: false
      state: 'published'
    }
  }
]

resource productApi 'Microsoft.ApiManagement/service/products/apis@2023-05-01-preview' = [
  for (e, i) in environments: {
    parent: product[i]
    name: api.name
  }
]

resource productPolicy 'Microsoft.ApiManagement/service/products/policies@2023-05-01-preview' = [
  for (e, i) in environments: {
    parent: product[i]
    name: 'policy'
    properties: {
      format: 'rawxml'
      value: e.policyXml
    }
    dependsOn: [funcKey, pairedUrl, primary]
  }
]

// One subscription (key) per environment, scoped to that environment's product.
resource envSub 'Microsoft.ApiManagement/service/subscriptions@2023-05-01-preview' = [
  for (e, i) in environments: {
    parent: apim
    name: 'mulesoft-${e.name}'
    properties: {
      displayName: 'MuleSoft ${e.label}'
      scope: product[i].id
      state: 'active'
    }
  }
]

// The console reads these keys from Key Vault through Key Vault references.
resource envSubSecret 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = [
  for (e, i) in environments: {
    parent: kv
    name: 'apim-sub-key-${e.name}'
    properties: {
      value: envSub[i].listSecrets().primaryKey
      contentType: 'APIM subscription key, ${e.label} environment'
    }
  }
]

// Negative-test key: valid for the API but in no environment product. Must be rejected (T09).
resource noEnvSub 'Microsoft.ApiManagement/service/subscriptions@2023-05-01-preview' = {
  parent: apim
  name: 'poc-no-environment'
  properties: {
    displayName: 'POC negative test (no environment)'
    scope: api.id
    state: 'active'
  }
}
