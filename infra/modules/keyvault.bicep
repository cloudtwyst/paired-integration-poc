// Key Vault holding every POC secret: the Function host key APIM uses to call the mocks, and the
// per-environment APIM subscription keys the test console uses (written by apim-config.bicep).
//
// Access model: vault access policies (not Azure RBAC), so the pipeline identity needs only
// Contributor on the resource group and never the right to create role assignments. Reads are
// granted to the APIM and Function App managed identities only (secrets: get). To move to RBAC:
// set enableRbacAuthorization=true and assign "Key Vault Secrets User" to the same two identities.

param location string
param name string
param tags object

@description('Managed identity object IDs that may read secrets (APIM, Function App).')
param readerPrincipalIds array

@secure()
@description('Function host key used by APIM to call the mock backends.')
param mockFunctionKey string

resource kv 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: false
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    publicNetworkAccess: 'Enabled'
    accessPolicies: [
      for id in readerPrincipalIds: {
        tenantId: subscription().tenantId
        objectId: id
        permissions: { secrets: ['get'] }
      }
    ]
  }
}

resource funcKeySecret 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: kv
  name: 'mock-func-key'
  properties: {
    value: mockFunctionKey
    contentType: 'Function host key used by APIM backends'
  }
}

output name string = kv.name
output vaultUri string = kv.properties.vaultUri
