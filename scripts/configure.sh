#!/usr/bin/env bash
# Post-deploy configuration (idempotent):
#   - push the Function host key into each APIM's secret named value "mock-func-key"
#   - reset paired base-URL named values to their deployed values (repairs an interrupted T03b)
#   - write .env.test (git-ignored) with gateway URLs and test subscription keys
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_config
guard_target
rg_exists && rg_is_poc || die "POC resource group $AZURE_RESOURCE_GROUP not found / not tagged."

FUNC_NAME="$(deployment_output functionAppName)"
FUNC_HOST="$(deployment_output functionHostName)"
QA_APIM="$(deployment_output qaApimName)"
UAT_APIM="$(deployment_output uatApimName)"

log "Waiting for Function host key"
KEY=""
for i in {1..20}; do
  KEY="$(azq functionapp keys list -g "$AZURE_RESOURCE_GROUP" -n "$FUNC_NAME" --query functionKeys.default -o tsv 2>/dev/null || true)"
  [[ -n "$KEY" ]] && break
  sleep 10
done
[[ -n "$KEY" ]] || die "Could not read Function host key for $FUNC_NAME"
mask "$KEY"

for pair in "$QA_APIM:qa2:qa2BaseUrl" "$UAT_APIM:uat2:uat2BaseUrl"; do
  IFS=: read -r apim paired out <<<"$pair"
  log "Configure $apim"
  az apim nv update -g "$AZURE_RESOURCE_GROUP" --service-name "$apim" \
    --named-value-id mock-func-key --value "$KEY" --secret true -o none
  az apim nv update -g "$AZURE_RESOURCE_GROUP" --service-name "$apim" \
    --named-value-id "${paired}-base-url" --value "$(deployment_output "$out")" -o none
  # Incremental deployments never delete; remove any API that is no longer defined in code
  # (e.g. after a rename) so only the current API path is exposed.
  for stale in $(azq apim api list -g "$AZURE_RESOURCE_GROUP" --service-name "$apim" --query "[?name!='sample-integration'].name" -o tsv); do
    log "Removing API '$stale' (not defined in code) from $apim"
    az apim api delete -g "$AZURE_RESOURCE_GROUP" --service-name "$apim" --api-id "$stale" --delete-revisions true --yes -o none
  done
done

sub_key() {
  azq rest --method post \
    --uri "https://management.azure.com/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/$AZURE_RESOURCE_GROUP/providers/Microsoft.ApiManagement/service/$1/subscriptions/poc-client/listSecrets?api-version=2022-08-01" \
    --query primaryKey -o tsv
}

QA_SUB_KEY="$(sub_key "$QA_APIM")"; mask "$QA_SUB_KEY"
UAT_SUB_KEY="$(sub_key "$UAT_APIM")"; mask "$UAT_SUB_KEY"

log "Give the test console its APIM subscription keys (server-side only)"
az functionapp config appsettings set -g "$AZURE_RESOURCE_GROUP" -n "$FUNC_NAME" -o none \
  --settings "QA_SUBSCRIPTION_KEY=$QA_SUB_KEY" "UAT_SUBSCRIPTION_KEY=$UAT_SUB_KEY"

log "Writing .env.test (git-ignored; contains test keys)"
umask 077
cat >"$ROOT/.env.test" <<EOF
AZURE_SUBSCRIPTION_ID=$AZURE_SUBSCRIPTION_ID
AZURE_RESOURCE_GROUP=$AZURE_RESOURCE_GROUP
API_PATH=$(deployment_output apiPath)
QA_APIM_NAME=$QA_APIM
UAT_APIM_NAME=$UAT_APIM
QA_GATEWAY_URL=$(deployment_output qaGatewayUrl)
UAT_GATEWAY_URL=$(deployment_output uatGatewayUrl)
QA_SUBSCRIPTION_KEY=$QA_SUB_KEY
UAT_SUBSCRIPTION_KEY=$UAT_SUB_KEY
QA2_BASE_URL=$(deployment_output qa2BaseUrl)
UAT2_BASE_URL=$(deployment_output uat2BaseUrl)
FUNC_BASE_URL=https://$FUNC_HOST/api
FUNC_KEY=$KEY
APPINSIGHTS_APP_ID=$(deployment_output appInsightsAppId)
EOF
log "Configured."
# Masked in CI logs; locally this prints the full link (it contains the function key, so don't share it).
log "Test console: https://$FUNC_HOST/api/poc/console?code=$KEY"
