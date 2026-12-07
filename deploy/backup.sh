#!/bin/sh
# Nightly database dumps of every environment, kept 14 days.
# Cron (deploy user):  30 2 * * * /opt/md/backup.sh >> /opt/md/backups/backup.log 2>&1
set -eu
dir=/opt/md/backups
mkdir -p "$dir"

for env in live dev; do
  [ -f "/opt/md/$env/.env" ] || continue
  out="$dir/$env-$(date +%F-%H%M).dump"
  (cd "/opt/md/$env" && docker compose exec -T db pg_dump -U garment -Fc garment) > "$out.part"
  mv "$out.part" "$out"
  echo "$(date -Is) $out"
done

find "$dir" -name '*.dump' -mtime +14 -delete
