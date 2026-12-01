// Paired Environment Integration Replication POC (HTTP path).
// Resource-group scoped; the resource group is created by scripts/deploy.sh and is POC-only.
targetScope = 'resourceGroup'

@description('Azure region for all POC resources.')
param location string = resourceGroup().location

@description('Prefix for APIM instance names. Instances are <prefix>-qa and <prefix>-uat. Must be globally unique.')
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
var openApiSpec = loadTextContent('../apim/api/openapi.yaml')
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
    // Default gateway host for APIM; computed (not read from the APIM modules) to avoid a dependency cycle.
    qaGatewayUrl: 'https://${apimNamePrefix}-qa.azure-api.net'
    uatGatewayUrl: 'https://${apimNamePrefix}-uat.azure-api.net'
  }
}

var mockBase = 'https://${func.outputs.hostName}/api/mock'

module apimQa 'modules/apim.bicep' = {
  name: 'apim-qa'
  params: {
    location: location
    name: '${apimNamePrefix}-qa'
    sku: apimSku
    publisherEmail: apimPublisherEmail
    publisherName: apimPublisherName
    envLabel: 'qa'
    pairedLabel: 'qa2'
    apiPath: apiPath
    primaryBackendUrl: empty(qaBackendUrl) ? '${mockBase}/qa/${apiPath}' : qaBackendUrl
    pairedBaseUrl: empty(qa2BackendUrl) ? '${mockBase}/qa2/${apiPath}' : qa2BackendUrl
    backendFunctionKey: effectiveKey
    policyXml: loadTextContent('../apim/policies/qa.xml')
    openApiSpec: openApiSpec
    appInsightsId: monitoring.outputs.appInsightsId
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    tags: union(tags, { 'paired-env': 'QA->QA2' })
  }
}

module apimUat 'modules/apim.bicep' = {
  name: 'apim-uat'
  params: {
    location: location
    name: '${apimNamePrefix}-uat'
    sku: apimSku
    publisherEmail: apimPublisherEmail
    publisherName: apimPublisherName
    envLabel: 'uat'
    pairedLabel: 'uat2'
    apiPath: apiPath
    primaryBackendUrl: empty(uatBackendUrl) ? '${mockBase}/uat/${apiPath}' : uatBackendUrl
    pairedBaseUrl: empty(uat2BackendUrl) ? '${mockBase}/uat2/${apiPath}' : uat2BackendUrl
    backendFunctionKey: effectiveKey
    policyXml: loadTextContent('../apim/policies/uat.xml')
    openApiSpec: openApiSpec
    appInsightsId: monitoring.outputs.appInsightsId
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    tags: union(tags, { 'paired-env': 'UAT->UAT2' })
  }
}

output functionAppName string = func.outputs.name
output functionHostName string = func.outputs.hostName
output qaApimName string = apimQa.outputs.name
output uatApimName string = apimUat.outputs.name
output qaGatewayUrl string = apimQa.outputs.gatewayUrl
output uatGatewayUrl string = apimUat.outputs.gatewayUrl
output qa2BaseUrl string = empty(qa2BackendUrl) ? '${mockBase}/qa2/${apiPath}' : qa2BackendUrl
output uat2BaseUrl string = empty(uat2BackendUrl) ? '${mockBase}/uat2/${apiPath}' : uat2BackendUrl
output appInsightsAppId string = monitoring.outputs.appInsightsAppId
output appInsightsName string = monitoring.outputs.appInsightsName
output apiPath string = apiPath
