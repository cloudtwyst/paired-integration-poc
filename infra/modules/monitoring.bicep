@description('Azure region.')
param location string

@description('Base name for monitoring resources.')
param baseName string

@minValue(30)
param retentionDays int = 30

param tags object

resource law 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'log-${baseName}'
  location: location
  tags: tags
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: retentionDays
  }
}

resource appi 'Microsoft.Insights/components@2020-02-02' = {
  name: 'appi-${baseName}'
  location: location
  tags: tags
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: law.id
    IngestionMode: 'LogAnalytics'
  }
}

output appInsightsId string = appi.id
output appInsightsName string = appi.name
output appInsightsAppId string = appi.properties.AppId
output appInsightsConnectionString string = appi.properties.ConnectionString
output workspaceId string = law.id
