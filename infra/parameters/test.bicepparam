// Values come from environment variables (see .env.example); nothing tenant-specific is committed.
using '../main.bicep'

param location = readEnvironmentVariable('AZURE_LOCATION')
param apimNamePrefix = readEnvironmentVariable('APIM_NAME')
param apimPublisherEmail = readEnvironmentVariable('APIM_PUBLISHER_EMAIL')
param apimSku = readEnvironmentVariable('APIM_SKU', 'Consumption')
param mockFunctionKey = readEnvironmentVariable('MOCK_FUNCTION_KEY', '')
