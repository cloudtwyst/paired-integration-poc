#!/usr/bin/env bash
# Shared helpers for deploy/configure/destroy. Sourced, not executed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOYMENT_NAME="paired-integration-poc"
POC_TAG_VALUE="paired-integration-poc"

# Git Bash on Windows: stop MSYS rewriting /subscriptions/... into C:/Program Files/Git/...
export MSYS_NO_PATHCONV=1

log()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }

# In GitHub Actions, hide a runtime secret from (public) logs. No-op locally.
mask() { if [[ -n "${GITHUB_ACTIONS:-}" && -n "${1:-}" ]]; then echo "::add-mask::$1"; fi; }

# az wrapper that strips CR (Windows az emits CRLF in tsv output).
azq() { az "$@" | tr -d '\r'; }

load_config() {
  # Optional local, git-ignored config file.
  if [[ -f "$ROOT/.env" ]]; then set -a; source "$ROOT/.env"; set +a; fi
  local missing=()
  for v in AZURE_SUBSCRIPTION_ID AZURE_LOCATION AZURE_RESOURCE_GROUP APIM_NAME; do
    [[ -n "${!v:-}" ]] || missing+=("$v")
  done
  ((${#missing[@]} == 0)) || die "Missing required variables: ${missing[*]} (set them or copy .env.example to .env)"
  APIM_SKU="${APIM_SKU:-Consumption}"
  export AZURE_SUBSCRIPTION_ID AZURE_LOCATION AZURE_RESOURCE_GROUP APIM_NAME APIM_SKU
}

# Never switch subscription automatically; refuse anything that looks like production.
guard_target() {
  command -v az >/dev/null || die "Azure CLI not found"
  local active name
  active="$(azq account show --query id -o tsv 2>/dev/null || true)"
  [[ -n "$active" ]] || die "Not logged in. Run: az login"
  [[ "$active" == "$AZURE_SUBSCRIPTION_ID" ]] || die "Active subscription ($active) != AZURE_SUBSCRIPTION_ID ($AZURE_SUBSCRIPTION_ID). Run 'az account set --subscription $AZURE_SUBSCRIPTION_ID' yourself if that is intended."
  name="$(azq account show --query name -o tsv)"
  if [[ "${name,,}" =~ prod || "${AZURE_RESOURCE_GROUP,,}" =~ prod ]]; then
    die "Refusing: subscription '$name' / resource group '$AZURE_RESOURCE_GROUP' looks like production."
  fi
  SUBSCRIPTION_NAME="$name"
}

confirm() {
  [[ "${ASSUME_YES:-0}" == "1" ]] && return 0
  local reply
  read -r -p "$1 [y/N] " reply
  [[ "$reply" =~ ^[Yy]$ ]]
}

rg_exists() { [[ "$(azq group exists -n "$AZURE_RESOURCE_GROUP")" == "true" ]]; }

rg_is_poc() {
  [[ "$(azq group show -n "$AZURE_RESOURCE_GROUP" --query "tags.purpose" -o tsv 2>/dev/null)" == "$POC_TAG_VALUE" ]]
}

deployment_output() {
  azq deployment group show -g "$AZURE_RESOURCE_GROUP" -n "$DEPLOYMENT_NAME" \
    --query "properties.outputs.$1.value" -o tsv
}
