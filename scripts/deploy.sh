#!/usr/bin/env bash
# Deploy the POC: infra (Bicep) -> mock backend code -> configure -> acceptance tests.
# Idempotent: safe to re-run. Usage: scripts/deploy.sh [--yes] [--skip-tests]
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

SKIP_TESTS=0
for a in "$@"; do
  case "$a" in
    --yes) ASSUME_YES=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    *) die "unknown argument: $a" ;;
  esac
done

load_config
guard_target
[[ -n "${APIM_PUBLISHER_EMAIL:-}" ]] || die "APIM_PUBLISHER_EMAIL is required (APIM resource property)"
export APIM_PUBLISHER_EMAIL

cat <<EOF

  Target subscription : $SUBSCRIPTION_NAME ($AZURE_SUBSCRIPTION_ID)
  Resource group      : $AZURE_RESOURCE_GROUP $(rg_exists && echo "(exists)" || echo "(will be created, tagged purpose=$POC_TAG_VALUE)")
  Region              : $AZURE_LOCATION
  Resources           : APIM ${APIM_NAME}-np ($APIM_SKU), products qa + uat
                        Key Vault (access policies: APIM + Function identities, read-only)
                        Function App + Y1 plan + storage account (mock QA/QA2/UAT/UAT2, test console)
                        Log Analytics workspace + Application Insights

EOF

if rg_exists; then
  rg_is_poc || die "Resource group exists but is not tagged purpose=$POC_TAG_VALUE. Refusing to deploy into it."
  # Re-deploy: pass the current function key so the APIM named value isn't reset to the placeholder.
  FUNC_NAME="$(deployment_output functionAppName 2>/dev/null || true)"
  if [[ -n "$FUNC_NAME" ]]; then
    MOCK_FUNCTION_KEY="$(azq functionapp keys list -g "$AZURE_RESOURCE_GROUP" -n "$FUNC_NAME" --query functionKeys.default -o tsv 2>/dev/null || true)"
  fi
  export MOCK_FUNCTION_KEY="${MOCK_FUNCTION_KEY:-}"
  mask "$MOCK_FUNCTION_KEY"
  log "What-if against existing resource group"
  az deployment group what-if -g "$AZURE_RESOURCE_GROUP" -n "$DEPLOYMENT_NAME" \
    --template-file "$ROOT/infra/main.bicep" --parameters "$ROOT/infra/parameters/test.bicepparam" \
    --result-format ResourceIdOnly
else
  export MOCK_FUNCTION_KEY=""
fi

confirm "Proceed with deployment?" || die "Aborted."

log "Resource group"
az group create -n "$AZURE_RESOURCE_GROUP" -l "$AZURE_LOCATION" \
  --tags purpose="$POC_TAG_VALUE" delete-after-test=true -o none

log "Infrastructure (APIM Consumption creation usually takes a few minutes)"
deploy_infra() {
  az deployment group create -g "$AZURE_RESOURCE_GROUP" -n "$DEPLOYMENT_NAME" \
    --template-file "$ROOT/infra/main.bicep" --parameters "$ROOT/infra/parameters/test.bicepparam" -o none
}
# A freshly created managed identity can take a minute to be usable for Key Vault access
# (APIM validates its Key Vault named value on creation). Retry once; the deployment is idempotent.
if ! deploy_infra; then
  warn "Deployment failed; retrying once in 60 s (identity propagation)"
  sleep 60
  deploy_infra
fi

FUNC_NAME="$(deployment_output functionAppName)"

log "Package mock backend"
STAGE="$ROOT/.build/mock-backend"
ZIP="$ROOT/.build/mock-backend.zip"
rm -rf "$STAGE" "$ZIP"; mkdir -p "$STAGE"
cp -r "$ROOT/src/mock-backend/"{host.json,package.json,package-lock.json,src} "$STAGE/"
(cd "$STAGE" && npm ci --omit=dev --no-audit --no-fund --silent)
if command -v zip >/dev/null; then
  (cd "$STAGE" && zip -qr "$ZIP" .)
else
  pwsh -NoProfile -Command "Compress-Archive -Path '$(cygpath -w "$STAGE")\\*' -DestinationPath '$(cygpath -w "$ZIP")' -Force"
fi

log "Deploy mock backend code to $FUNC_NAME"
az functionapp deployment source config-zip -g "$AZURE_RESOURCE_GROUP" -n "$FUNC_NAME" --src "$ZIP" -o none

"$ROOT/scripts/configure.sh"

if ((SKIP_TESTS == 0)); then
  log "Acceptance tests"
  "$ROOT/tests/run-all.sh"
fi
