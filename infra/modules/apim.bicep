// One APIM gateway per primary environment (QA or UAT). Each exposes the identical API path,
// so the caller-facing contract does not change; only the gateway host differs per environment,
// mirroring how separate QA/UAT gateways would exist in practice.

param location string
param name string

@allowed(['Consumption', 'Developer', 'BasicV2', 'StandardV2'])
param sku string

param publisherEmail string
param publisherName string

@description('Primary environment label, lower case: qa | uat')
@allowed(['qa', 'uat'])
param envLabel string

@description('Paired environment label, lower case: qa2 | uat2')
@allowed(['qa2', 'uat2'])
param pairedLabel string

param apiPath string
param primaryBackendUrl string
param pairedBaseUrl string

@secure()
param backendFunctionKey string

param policyXml string
param openApiSpec string
param appInsightsId string
param appInsightsConnectionString string
param tags object

resource apim 'Microsoft.ApiManagement/service@2023-05-01-preview' = {
  name: name
  location: location
  tags: tags
  sku: {
    name: sku
    capacity: sku == 'Consumption' ? 0 : 1
  }
  identity: { type: 'SystemAssigned' }
  properties: {
    publisherEmail: publisherEmail
    publisherName: publisherName
  }
}

resource funcKey 'Microsoft.ApiManagement/service/namedValues@2023-05-01-preview' = {
  parent: apim
  name: 'mock-func-key'
  properties: {
    displayName: 'mock-func-key'
    secret: true
    value: backendFunctionKey
  }
}

resource pairedUrl 'Microsoft.ApiManagement/service/namedValues@2023-05-01-preview' = {
  parent: apim
  name: '${pairedLabel}-base-url'
  properties: {
    displayName: '${pairedLabel}-base-url'
    secret: false
    value: pairedBaseUrl
  }
}

resource primary 'Microsoft.ApiManagement/service/backends@2023-05-01-preview' = {
  parent: apim
  name: '${envLabel}-primary'
  properties: {
    description: 'Authoritative ${toUpper(envLabel)} backend (synchronous)'
    protocol: 'http'
    url: primaryBackendUrl
    credentials: {
      header: { 'x-functions-key': ['{{mock-func-key}}'] }
    }
    tls: { validateCertificateChain: true, validateCertificateName: true }
  }
  dependsOn: [funcKey]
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
    displayName: 'Sample Integration API (${toUpper(envLabel)})'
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
    value: policyXml
  }
  dependsOn: [funcKey, pairedUrl, primary]
}

resource testSub 'Microsoft.ApiManagement/service/subscriptions@2023-05-01-preview' = {
  parent: apim
  name: 'poc-client'
  properties: {
    displayName: 'POC client (tests + console)'
    scope: api.id
    state: 'active'
  }
}

output name string = apim.name
output gatewayUrl string = apim.properties.gatewayUrl
