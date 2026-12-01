// Paired Environment Integration Replication POC (HTTP path), non-prod tier.
//
// One APIM instance serves every non-prod environment. The caller's subscription key selects the
// environment (product "qa" or "uat"); each product mirrors its primary to its paired environment.
// Prod would be a separate deployment of this template into a prod subscription.
//
// Resource-group scoped; the resource group is created by scripts/deploy.sh and is POC-only.
targetScope = 'resourceGroup'

@description('Azure region for all POC resources.')
param location string = resourceGroup().location

@description('Prefix for the APIM instance name. The non-prod instance is <prefix>-np. Must be globally unique.')
@minLength(3)
@maxLength(40)
param apimNamePrefix string

@description('APIM SKU. Consumption is cheapest and fastest to create; verify policy support before switching.')
@allowed(['Consumption', 'Developer', 'BasicV2', 'StandardV2'])
param apimSku string = 'Consumption'

@description('APIM publisher email (required by the APIM resource).')
param apimPublisherEmail string

param apimPublisherName string = 'Paired Integration POC'

@description('Function host key used by APIM to call the mocks. Empty on first deploy; scripts/configure.sh sets it.')
@secure()
param mockFunctionKey string = ''

@minValue(30)
param logRetentionDays int = 30

@description('Optional real backend URLs (full base URL including the API path). Empty = use the mock Function App.')
param qaBackendUrl string = ''
param qa2BackendUrl string = ''
param uatBackendUrl string = ''
param uat2BackendUrl string = ''

param tags object = {
  purpose: 'paired-integration-poc'
  'delete-after-test': 'true'
}

var suffix = uniqueString(resourceGroup().id)
var apiPath = 'integration/v1'
var apimName = '${apimNamePrefix}-np'
// Default APIM gateway host; computed rather than read from the APIM module to avoid a dependency cycle.
var gatewayUrl = 'https://${apimName}.azure-api.net'
var keyVaultName = 'kv-ppoc-${take(suffix, 13)}'
var effectiveKey = empty(mockFunctionKey) ? 'pending-configure-sh' : mockFunctionKey

module monitoring 'modules/monitoring.bicep' = {
  name: 'monitoring'
  params: {
    location: location
    baseName: 'paired-poc-${suffix}'
    retentionDays: logRetentionDays
    tags: tags
  }
}

module func 'modules/function-app.bicep' = {
  name: 'mock-backends'
  params: {
    location: location
    name: 'func-paired-poc-${suffix}'
    storageName: take('stpairedpoc${suffix}', 24)
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    tags: tags
    apiPath: apiPath
    gatewayUrl: gatewayUrl
    keyVaultName: keyVaultName
  }
}

module apimService 'modules/apim-service.bicep' = {
  name: 'apim-service'
  params: {
    location: location
    name: apimName
    sku: apimSku
    publisherEmail: apimPublisherEmail
    publisherName: apimPublisherName
    tags: union(tags, { tier: 'non-prod' })
  }
}

module keyVault 'modules/keyvault.bicep' = {
  name: 'key-vault'
  params: {
    location: location
    name: keyVaultName
    tags: tags
    readerPrincipalIds: [func.outputs.principalId, apimService.outputs.principalId]
    mockFunctionKey: effectiveKey
  }
}

var mockBase = 'https://${func.outputs.hostName}/api/mock'
var qa2Url = empty(qa2BackendUrl) ? '${mockBase}/qa2/${apiPath}' : qa2BackendUrl
var uat2Url = empty(uat2BackendUrl) ? '${mockBase}/uat2/${apiPath}' : uat2BackendUrl

module apimConfig 'modules/apim-config.bicep' = {
  name: 'apim-config'
  params: {
    apimName: apimService.outputs.name
    apiPath: apiPath
    openApiSpec: loadTextContent('../apim/api/openapi.yaml')
    apiPolicyXml: loadTextContent('../apim/policies/api.xml')
    keyVaultName: keyVault.outputs.name
    appInsightsId: monitoring.outputs.appInsightsId
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    environments: [
      {
        name: 'qa'
        label: 'QA'
        paired: 'qa2'
        primaryBackendUrl: empty(qaBackendUrl) ? '${mockBase}/qa/${apiPath}' : qaBackendUrl
        pairedBaseUrl: qa2Url
        policyXml: loadTextContent('../apim/policies/qa.xml')
      }
      {
        name: 'uat'
        label: 'UAT'
        paired: 'uat2'
        primaryBackendUrl: empty(uatBackendUrl) ? '${mockBase}/uat/${apiPath}' : uatBackendUrl
        pairedBaseUrl: uat2Url
        policyXml: loadTextContent('../apim/policies/uat.xml')
      }
    ]
  }
}

output functionAppName string = func.outputs.name
output functionHostName string = func.outputs.hostName
output apimName string = apimService.outputs.name
output gatewayUrl string = apimService.outputs.gatewayUrl
output keyVaultName string = keyVault.outputs.name
output qa2BaseUrl string = qa2Url
output uat2BaseUrl string = uat2Url
output appInsightsAppId string = monitoring.outputs.appInsightsAppId
output appInsightsName string = monitoring.outputs.appInsightsName
output apiPath string = apiPath
