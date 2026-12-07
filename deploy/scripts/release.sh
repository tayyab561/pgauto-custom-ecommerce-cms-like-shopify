#!/usr/bin/env bash
# Applies one release to every store on this server, in one step (ADR 0004).
#
#   deploy/scripts/release.sh <git-ref>
#
# 1. Builds one image for the ref.
# 2. For every store: dump its database, then `prisma migrate deploy`.
#    Any failure stops here, before a single app is switched; stores already
#    migrated keep running the previous release (migrations must be
#    backward-compatible with it: expand first, contract a release later).
# 3. For every store: start the new api, worker, storefront and admin and
#    wait for the api and worker to report ready.
#
# Rollback = run it again with the previous ref (apps only; migrations are
# forward-only). The ref of the last good release is in stores/.release.
#
# The whole script is one function, parsed before it runs: `git checkout`
# below rewrites this file (and lib.sh) on disk, and bash reads a script as
# it goes, so a rollback to a ref with a different release.sh would run a
# mix of the two (local dry run, 2026-12-06). lib.sh is sourced first, so the
# helpers in use are this release's, whatever the ref checks out.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

main() {
  local REF="${1:?usage: release.sh <git-ref>}" SHA env_file store
  cd "$REPO_DIR"
  git fetch --quiet --tags origin
  git checkout --quiet --detach "$REF"
  SHA="$(git rev-parse --short HEAD)"
  export IMAGE="pgautohub:$SHA"

  echo "==> Building $IMAGE"
  docker build -f deploy/Dockerfile -t "$IMAGE" .

  mapfile -t STORES < <(store_env_files)

  echo "==> Backing up and migrating ${#STORES[@]} store(s)"
  for env_file in "${STORES[@]}"; do
    store="$(env_value "$env_file" STORE_ID)"
    echo "--- $store"
    store_compose "$env_file" up -d --wait postgres redis
    "$DEPLOY_DIR/scripts/backup.sh" "$env_file" "pre-$SHA"
    store_compose "$env_file" run --rm migrate
  done

  echo "==> Rolling out"
  for env_file in "${STORES[@]}"; do
    store="$(env_value "$env_file" STORE_ID)"
    echo "--- $store"
    store_compose "$env_file" up -d --remove-orphans api worker storefront admin
    wait_healthy "$store-api-1"
    wait_healthy "$store-worker-1"
  done

  echo "$SHA $REF $(date -u +%FT%TZ)" >> "$STORES_DIR/.release"
  echo "==> Released $SHA to: $(for f in "${STORES[@]}"; do env_value "$f" STORE_ID; done | tr '\n' ' ')"
}

main "$@"
exit
