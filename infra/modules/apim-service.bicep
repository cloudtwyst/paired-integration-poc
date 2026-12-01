// The single non-prod APIM instance (service + managed identity only).
// Its configuration lives in apim-config.bicep, deployed after Key Vault grants this identity access.

param location string
param name string

@allowed(['Consumption', 'Developer', 'BasicV2', 'StandardV2'])
param sku string

param publisherEmail string
param publisherName string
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

output name string = apim.name
output principalId string = apim.identity.principalId
output gatewayUrl string = apim.properties.gatewayUrl
