# Shared helpers for the deploy scripts. Sourced, not run.
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_DIR="$(cd "$DEPLOY_DIR/.." && pwd)"
STORES_DIR="$DEPLOY_DIR/stores"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/pgautohub}"

# Reads one variable from a store env file without sourcing it (values may
# contain characters a shell would interpret).
env_value() {
  local file="$1" key="$2"
  grep -E "^${key}=" "$file" | tail -n1 | cut -d= -f2-
}

store_env_files() {
  local files=("$STORES_DIR"/*.env)
  [[ -e "${files[0]}" ]] || { echo "No store env files in $STORES_DIR" >&2; exit 1; }
  printf '%s\n' "${files[@]}"
}

# docker compose for one store. Needs IMAGE for app services.
# DEPLOY_COMPOSE_EXTRA: extra compose files (space-separated, relative to the
# repo), e.g. deploy/local/store.override.yml for a local dry run. Unset on
# a real server.
store_compose() {
  # Absolute: compose resolves `env_file:` against the compose file's folder,
  # so a relative path given on the command line broke restore.sh after the
  # database was already replaced (local dry run, 2026-12-06).
  local env_file
  env_file="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"; shift
  local files=(-f "$DEPLOY_DIR/store/compose.yml") extra
  for extra in ${DEPLOY_COMPOSE_EXTRA:-}; do files+=(-f "$REPO_DIR/$extra"); done
  STORE_ENV_FILE="$env_file" docker compose \
    -p "$(env_value "$env_file" STORE_ID)" \
    "${files[@]}" \
    --env-file "$env_file" "$@"
}

wait_healthy() {
  local container="$1" timeout="${2:-180}" waited=0 status
  while (( waited < timeout )); do
    status="$(docker inspect -f '{{.State.Health.Status}}' "$container" 2>/dev/null || echo missing)"
    [[ "$status" == healthy ]] && return 0
    sleep 5; waited=$((waited + 5))
  done
  echo "$container is not healthy after ${timeout}s (last: $status)" >&2
  docker logs --tail 50 "$container" >&2 || true
  return 1
}
