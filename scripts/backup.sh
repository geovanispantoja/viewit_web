#!/usr/bin/env sh
# Copia de la base de datos. Ponlo en el cron del VPS, p. ej. todas las noches a las 3:
#   0 3 * * * /opt/viewit/scripts/backup.sh >> /opt/viewit/backups/backup.log 2>&1
set -eu
cd "$(dirname "$0")/.."
f="backups/viewit-$(date +%Y%m%d-%H%M).sql.gz"
docker compose exec -T db pg_dump -U viewit viewit | gzip > "$f"
# guarda solo los últimos 14
ls -1t backups/viewit-*.sql.gz | tail -n +15 | xargs -r rm --
echo "copia creada: $f"
