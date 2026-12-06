#!/usr/bin/env bash
# Dumps a store's database (pg_dump custom format) and copies it off-site.
#
#   deploy/scripts/backup.sh all                 # every store (nightly cron)
#   deploy/scripts/backup.sh <store.env> [label] # one store (release.sh)
#
# Cron, as the deploy user:
#   15 3 * * * /srv/pgautohub/deploy/scripts/backup.sh all >> /var/log/pgautohub-backup.log 2>&1
#
# Local dumps older than 7 days are deleted; set a lifecycle rule (e.g. 35
# days) on the off-site bucket for the rest. A dump holds customer data:
# the off-site bucket must be private, encrypted at rest, and separate from
# the media bucket.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

backup_store() {
  local env_file="$1" label="${2:-nightly}"
  local store user db stamp dir file
  store="$(env_value "$env_file" STORE_ID)"
  user="$(env_value "$env_file" POSTGRES_USER)"
  db="$(env_value "$env_file" POSTGRES_DB)"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  dir="$BACKUP_DIR/$store"
  file="$dir/$store-$stamp-$label.dump"
  mkdir -p "$dir"
  chmod 700 "$dir"

  # pg_dump runs in the store's own Postgres container: no published port.
  docker exec "$store-postgres-1" pg_dump -U "$user" -d "$db" --format=custom --no-owner > "$file.partial"
  mv "$file.partial" "$file"
  echo "$store: $(du -h "$file" | cut -f1) -> $file"

  local uri endpoint
  uri="$(env_value "$env_file" BACKUP_S3_URI || true)"
  if [[ -n "$uri" ]]; then
    endpoint="$(env_value "$env_file" BACKUP_S3_ENDPOINT || true)"
    docker run --rm -v "$dir:/backups:ro" \
      -e AWS_ACCESS_KEY_ID="$(env_value "$env_file" BACKUP_S3_ACCESS_KEY)" \
      -e AWS_SECRET_ACCESS_KEY="$(env_value "$env_file" BACKUP_S3_SECRET_KEY)" \
      -e AWS_DEFAULT_REGION=auto \
      amazon/aws-cli ${endpoint:+--endpoint-url "$endpoint"} \
      s3 cp "/backups/$(basename "$file")" "$uri/$(basename "$file")" --only-show-errors
    echo "$store: copied to $uri"
  else
    echo "$store: BACKUP_S3_URI not set, local copy only" >&2
  fi
  find "$dir" -name '*.dump' -mtime +7 -delete
}

if [[ "${1:-}" == all ]]; then
  status=0
  while read -r env_file; do backup_store "$env_file" nightly || status=1; done < <(store_env_files)
  exit "$status"
fi
backup_store "${1:?usage: backup.sh all | <store.env> [label]}" "${2:-manual}"
