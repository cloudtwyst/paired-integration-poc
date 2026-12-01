#!/usr/bin/env bash
# Post-deploy configuration (idempotent):
#   - store the Function host key in Key Vault (secret "mock-func-key") and make APIM re-read it
#   - reset the paired base-URL named values to their deployed values (repairs an interrupted T03b)
#   - remove APIs no longer defined in code
#   - write .env.test (git-ignored) with the gateway URL and per-environment subscription keys
# Secrets are written through the Azure Resource Manager API, so the caller needs only Contributor
# on the resource group (no Key Vault data-plane rights).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_config
guard_target
rg_exists && rg_is_poc || die "POC resource group $AZURE_RESOURCE_GROUP not found / not tagged."

FUNC_NAME="$(deployment_output functionAppName)"
FUNC_HOST="$(deployment_output functionHostName)"
APIM="$(deployment_output apimName)"
KV="$(deployment_output keyVaultName)"
RG_ID="/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/$AZURE_RESOURCE_GROUP"
APIM_ID="$RG_ID/providers/Microsoft.ApiManagement/service/$APIM"

log "Waiting for Function host key"
KEY=""
for i in {1..20}; do
  KEY="$(azq functionapp keys list -g "$AZURE_RESOURCE_GROUP" -n "$FUNC_NAME" --query functionKeys.default -o tsv 2>/dev/null || true)"
  [[ -n "$KEY" ]] && break
  sleep 10
done
[[ -n "$KEY" ]] || die "Could not read Function host key for $FUNC_NAME"
mask "$KEY"

log "Store Function host key in Key Vault $KV"
BODY="$(mktemp)"; trap 'rm -f "$BODY"' EXIT
printf '{"properties":{"value":"%s","contentType":"Function host key used by APIM backends"}}' "$KEY" >"$BODY"
az rest --method put -o none --body "@$BODY" \
  --uri "https://management.azure.com$RG_ID/providers/Microsoft.KeyVault/vaults/$KV/secrets/mock-func-key?api-version=2023-07-01"
rm -f "$BODY"

log "APIM $APIM: refresh Key Vault named value"
az rest --method post -o none \
  --uri "https://management.azure.com$APIM_ID/namedValues/mock-func-key/refreshSecret?api-version=2023-05-01-preview"

for pair in qa2:qa2BaseUrl uat2:uat2BaseUrl; do
  IFS=: read -r paired out <<<"$pair"
  az apim nv update -g "$AZURE_RESOURCE_GROUP" --service-name "$APIM" \
    --named-value-id "${paired}-base-url" --value "$(deployment_output "$out")" -o none
done

# Incremental deployments never delete; remove any API that is no longer defined in code.
for stale in $(azq apim api list -g "$AZURE_RESOURCE_GROUP" --service-name "$APIM" --query "[?name!='sample-integration'].name" -o tsv); do
  log "Removing API '$stale' (not defined in code) from $APIM"
  az apim api delete -g "$AZURE_RESOURCE_GROUP" --service-name "$APIM" --api-id "$stale" --delete-revisions true --yes -o none
done

sub_key() {
  azq rest --method post \
    --uri "https://management.azure.com$APIM_ID/subscriptions/$1/listSecrets?api-version=2022-08-01" \
    --query primaryKey -o tsv
}
QA_SUB_KEY="$(sub_key mulesoft-qa)"; mask "$QA_SUB_KEY"
UAT_SUB_KEY="$(sub_key mulesoft-uat)"; mask "$UAT_SUB_KEY"
NOENV_SUB_KEY="$(sub_key poc-no-environment)"; mask "$NOENV_SUB_KEY"
GATEWAY="$(deployment_output gatewayUrl)"

log "Writing .env.test (git-ignored; contains test keys)"
umask 077
cat >"$ROOT/.env.test" <<EOF
AZURE_SUBSCRIPTION_ID=$AZURE_SUBSCRIPTION_ID
AZURE_RESOURCE_GROUP=$AZURE_RESOURCE_GROUP
API_PATH=$(deployment_output apiPath)
APIM_NAME=$APIM
QA_APIM_NAME=$APIM
UAT_APIM_NAME=$APIM
QA_GATEWAY_URL=$GATEWAY
UAT_GATEWAY_URL=$GATEWAY
NOENV_GATEWAY_URL=$GATEWAY
QA_SUBSCRIPTION_KEY=$QA_SUB_KEY
UAT_SUBSCRIPTION_KEY=$UAT_SUB_KEY
NOENV_SUBSCRIPTION_KEY=$NOENV_SUB_KEY
QA2_BASE_URL=$(deployment_output qa2BaseUrl)
UAT2_BASE_URL=$(deployment_output uat2BaseUrl)
FUNC_BASE_URL=https://$FUNC_HOST/api
FUNC_KEY=$KEY
APPINSIGHTS_APP_ID=$(deployment_output appInsightsAppId)
EOF
log "Configured."
# Masked in CI logs; locally this prints the full link (it contains the function key, so don't share it).
log "Test console: https://$FUNC_HOST/api/poc/console?code=$KEY"
