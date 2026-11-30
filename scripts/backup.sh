#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
[ -f .env ] && . ./.env

BACKUP_DIR=${BACKUP_DIR:-./backups}
KEEP_DAYS=${BACKUP_KEEP_DAYS:-28}
STAMP=$(date +%Y%m%d_%H%M%S)
FILE="$BACKUP_DIR/${DB_NAME:-technoprokat}_$STAMP.dump"
mkdir -p "$BACKUP_DIR"

started=$(date +%s)
docker compose exec -T db pg_dump -U technoprokat_owner -d "${DB_NAME:-technoprokat}" -Fc --no-owner > "$FILE.part"
mv "$FILE.part" "$FILE"

if [ -n "${BACKUP_KEY_FILE:-}" ]; then
  openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -in "$FILE" -out "$FILE.enc" -pass "file:$BACKUP_KEY_FILE"
  rm "$FILE"
  FILE="$FILE.enc"
fi

size=$(wc -c < "$FILE" | tr -d ' ')
echo "$(date '+%Y-%m-%d %H:%M:%S') копия $FILE, $size байт, $(( $(date +%s) - started )) с" | tee -a "$BACKUP_DIR/backup.log"

if [ -n "${BACKUP_MIRROR_DIR:-}" ]; then
  mkdir -p "$BACKUP_MIRROR_DIR"
  cp "$FILE" "$BACKUP_MIRROR_DIR/" && echo "дублирована в $BACKUP_MIRROR_DIR"
  find "$BACKUP_MIRROR_DIR" -name 'technoprokat_*.dump*' -mtime +"$KEEP_DAYS" -delete
fi

find "$BACKUP_DIR" -name 'technoprokat_*.dump*' -mtime +"$KEEP_DAYS" -print -delete | sed 's/^/удалена устаревшая копия: /'
