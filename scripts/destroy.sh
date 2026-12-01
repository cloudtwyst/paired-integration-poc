#!/usr/bin/env bash
# Remove all POC resources. Only touches a resource group tagged purpose=paired-integration-poc.
#   scripts/destroy.sh [--yes]            delete the resource group, then purge soft-deleted APIM
#   scripts/destroy.sh [--yes] --keep-rg  empty the resource group (Complete-mode deploy of an empty
#                                         template) but keep it; used by CI, whose identity only has
#                                         Contributor on this RG and would lose access if it were deleted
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

if ! rg_exists; then
  log "Resource group $AZURE_RESOURCE_GROUP does not exist; nothing to delete."
else
  rg_is_poc || die "Resource group $AZURE_RESOURCE_GROUP is not tagged purpose=$POC_TAG_VALUE. Refusing to delete."
  log "Resources that will be deleted:"
  az resource list -g "$AZURE_RESOURCE_GROUP" --query "[].{name:name, type:type}" -o table
  if ((KEEP_RG)); then
    confirm "Delete all resources in $AZURE_RESOURCE_GROUP (keeping the group) in $SUBSCRIPTION_NAME?" || die "Aborted."
    az deployment group create -g "$AZURE_RESOURCE_GROUP" -n "${DEPLOYMENT_NAME}-empty" \
      --mode Complete --template-file "$ROOT/infra/empty.bicep" -o none
  else
    confirm "Delete resource group $AZURE_RESOURCE_GROUP in $SUBSCRIPTION_NAME?" || die "Aborted."
    az group delete -n "$AZURE_RESOURCE_GROUP" --yes
  fi
fi

for apim in "${APIM_NAME}-qa" "${APIM_NAME}-uat"; do
  if [[ -n "$(azq apim deletedservice show --service-name "$apim" -l "$AZURE_LOCATION" --query name -o tsv 2>/dev/null || true)" ]]; then
    log "Purging soft-deleted APIM $apim"
    az apim deletedservice purge --service-name "$apim" -l "$AZURE_LOCATION" \
      || warn "Could not purge $apim (needs subscription-level permission); the name frees up after the soft-delete period."
  fi
done

rm -f "$ROOT/.env.test"
log "Destroyed."
