#!/usr/bin/env bash
# Remove POC resources. Only touches a resource group tagged purpose=paired-integration-poc.
#   scripts/destroy.sh [--yes]            delete the resource group, then purge the soft-deleted
#                                         APIM and Key Vault so names can be reused (needs rights at
#                                         subscription level, e.g. Owner/Contributor on the subscription)
#   scripts/destroy.sh [--yes] --keep-rg  delete every resource except the Key Vault, keeping the group.
#                                         Used by CI, whose identity only has Contributor on this RG:
#                                         deleting the RG would remove its access, and a deleted vault
#                                         would block the next deploy (soft-delete name clash) because CI
#                                         cannot purge it. The idle vault costs nothing.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
KEEP_RG=0
for a in "$@"; do
  case "$a" in
    --yes) ASSUME_YES=1 ;;
    --keep-rg) KEEP_RG=1 ;;
    *) die "unknown argument: $a" ;;
  esac
done
load_config
guard_target

KV_NAME=""
if ! rg_exists; then
  log "Resource group $AZURE_RESOURCE_GROUP does not exist; nothing to delete."
else
  rg_is_poc || die "Resource group $AZURE_RESOURCE_GROUP is not tagged purpose=$POC_TAG_VALUE. Refusing to delete."
  KV_NAME="$(azq resource list -g "$AZURE_RESOURCE_GROUP" --resource-type Microsoft.KeyVault/vaults --query "[0].name" -o tsv)"
  log "Resources in $AZURE_RESOURCE_GROUP:"
  az resource list -g "$AZURE_RESOURCE_GROUP" --query "[].{name:name, type:type}" -o table
  if ((KEEP_RG)); then
    confirm "Delete all resources except Key Vault '$KV_NAME' (keeping the group)?" || die "Aborted."
    # Dependency order first, then a sweep of anything left (e.g. smart-detection alert rules).
    for t in Microsoft.ApiManagement/service Microsoft.Web/sites Microsoft.Web/serverfarms \
             Microsoft.Insights/components Microsoft.OperationalInsights/workspaces Microsoft.Storage/storageAccounts; do
      ids="$(azq resource list -g "$AZURE_RESOURCE_GROUP" --resource-type "$t" --query "[].id" -o tsv)"
      [[ -n "$ids" ]] && { log "Deleting $t"; az resource delete --ids $ids -o none; }
    done
    ids="$(azq resource list -g "$AZURE_RESOURCE_GROUP" --query "[?type!='Microsoft.KeyVault/vaults'].id" -o tsv)"
    [[ -n "$ids" ]] && { log "Deleting remaining resources"; az resource delete --ids $ids -o none; }
  else
    confirm "Delete resource group $AZURE_RESOURCE_GROUP in $SUBSCRIPTION_NAME?" || die "Aborted."
    az group delete -n "$AZURE_RESOURCE_GROUP" --yes
    if [[ -n "$KV_NAME" ]]; then
      log "Purging soft-deleted Key Vault $KV_NAME"
      az keyvault purge --name "$KV_NAME" -l "$AZURE_LOCATION" \
        || warn "Could not purge $KV_NAME; it is released after its 7-day soft-delete period."
    fi
  fi
fi

for apim in "${APIM_NAME}-np" "${APIM_NAME}-qa" "${APIM_NAME}-uat"; do
  if [[ -n "$(azq apim deletedservice show --service-name "$apim" -l "$AZURE_LOCATION" --query name -o tsv 2>/dev/null || true)" ]]; then
    log "Purging soft-deleted APIM $apim"
    az apim deletedservice purge --service-name "$apim" -l "$AZURE_LOCATION" \
      || warn "Could not purge $apim (needs subscription-level permission); the name frees up after the soft-delete period."
  fi
done

rm -f "$ROOT/.env.test"
log "Destroyed."
