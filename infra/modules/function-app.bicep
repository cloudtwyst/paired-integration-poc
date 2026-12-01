// One Function App hosting all four mock backends (routes /api/mock/{qa|qa2|uat|uat2}/...).
// Windows Consumption (Y1): cheapest option that supports zip deploy without remote build.

param location string
param name string
param storageName string
param appInsightsConnectionString string
param tags object

@description('Console settings: API path and the two APIM gateway base URLs.')
param apiPath string
param qaGatewayUrl string
param uatGatewayUrl string

resource st 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  tags: tags
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
  }
}

resource plan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: 'plan-${name}'
  location: location
  tags: tags
  sku: { name: 'Y1', tier: 'Dynamic' }
  properties: {}
}

var storageConn = 'DefaultEndpointsProtocol=https;AccountName=${st.name};EndpointSuffix=${environment().suffixes.storage};AccountKey=${st.listKeys().keys[0].value}'

resource site 'Microsoft.Web/sites@2023-12-01' = {
  name: name
  location: location
  tags: tags
  kind: 'functionapp'
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    siteConfig: {
      minTlsVersion: '1.2'
      ftpsState: 'Disabled'
      use32BitWorkerProcess: false
      appSettings: [
        { name: 'AzureWebJobsStorage', value: storageConn }
        { name: 'WEBSITE_CONTENTAZUREFILECONNECTIONSTRING', value: storageConn }
        { name: 'WEBSITE_CONTENTSHARE', value: toLower(name) }
        { name: 'FUNCTIONS_EXTENSION_VERSION', value: '~4' }
        { name: 'FUNCTIONS_WORKER_RUNTIME', value: 'node' }
        { name: 'WEBSITE_NODE_DEFAULT_VERSION', value: '~22' }
        { name: 'WEBSITE_RUN_FROM_PACKAGE', value: '1' }
        { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsightsConnectionString }
        { name: 'RECEIPTS_TABLE_CONNECTION', value: storageConn }
        // Persistent failure/delay switches (in addition to per-request x-poc-* headers).
        { name: 'FAIL_BACKENDS', value: '' }
        { name: 'DELAY_BACKENDS', value: '' }
        // Test console. QA_/UAT_SUBSCRIPTION_KEY are added by scripts/configure.sh after APIM exists.
        { name: 'API_PATH', value: apiPath }
        { name: 'QA_GATEWAY_URL', value: qaGatewayUrl }
        { name: 'UAT_GATEWAY_URL', value: uatGatewayUrl }
      ]
    }
  }
}

output name string = site.name
output hostName string = site.properties.defaultHostName
