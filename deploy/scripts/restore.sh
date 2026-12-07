#!/usr/bin/env bash
# Restores a dump into a store's database, replacing its contents.
#
#   deploy/scripts/restore.sh <store.env> <file.dump> --yes
#
# Refuses a dump of another store (its store_identity row names a different
# STORE_ID) and a dump with no identity at all. Stops the store's
# apps, takes a safety dump of the current database, restores with
# pg_restore --clean, runs pending migrations, and starts the apps again.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

ENV_FILE="${1:?usage: restore.sh <store.env> <file.dump> --yes}"
DUMP="${2:?usage: restore.sh <store.env> <file.dump> --yes}"
[[ "${3:-}" == --yes ]] || { echo "This replaces the store's database. Re-run with --yes." >&2; exit 1; }
[[ -f "$DUMP" ]] || { echo "No such file: $DUMP" >&2; exit 1; }

STORE="$(env_value "$ENV_FILE" STORE_ID)"
USER_="$(env_value "$ENV_FILE" POSTGRES_USER)"
DB="$(env_value "$ENV_FILE" POSTGRES_DB)"
PG="$STORE-postgres-1"
export IMAGE="${IMAGE:-$(docker inspect -f '{{.Config.Image}}' "$STORE-api-1")}"

dump_store="$(docker exec -i "$PG" pg_restore --data-only --table=store_identity -f - < "$DUMP" \
  | awk '/^COPY .*store_identity/{getline; split($0, f, "\t"); print f[2]; exit}')"
# A dump with no identity row is refused too: every live store's database
# has one (the API writes it at boot), and without it the apps would claim
# whatever data the dump holds as this store's (local dry run, 2026-12-06).
if [[ -z "$dump_store" ]]; then
  echo "Refusing: this dump has no store identity, so it cannot be shown to be \"$STORE\"'s." >&2
  exit 1
fi
if [[ "$dump_store" != "$STORE" ]]; then
  echo "Refusing: this dump belongs to store \"$dump_store\", not \"$STORE\"." >&2
  exit 1
fi

echo "==> Stopping $STORE apps"
store_compose "$ENV_FILE" stop api worker storefront admin
"$DEPLOY_DIR/scripts/backup.sh" "$ENV_FILE" pre-restore

echo "==> Restoring $(basename "$DUMP") into $STORE"
docker exec -i "$PG" pg_restore -U "$USER_" -d "$DB" --clean --if-exists --no-owner --single-transaction < "$DUMP"

store_compose "$ENV_FILE" run --rm migrate
store_compose "$ENV_FILE" up -d api worker storefront admin
wait_healthy "$STORE-api-1"
wait_healthy "$STORE-worker-1"
echo "==> Restored. Check the admin, then re-run the availability refresh and feed if needed."
