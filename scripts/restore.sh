#!/bin/sh
# восстановление БД из резервной копии; при любой ошибке API запускается снова
set -eu
cd "$(dirname "$0")/.."
[ -f .env ] && . ./.env

FILE=${1:?укажите файл резервной копии}
DB_NAME=${DB_NAME:-technoprokat}
[ -f "$FILE" ] || { echo "Файл $FILE не найден"; exit 1; }

TMP=$(mktemp)
chmod 600 "$TMP"
api_stopped=0
finish() {
  status=$?
  rm -f "$TMP"
  if [ "$status" -ne 0 ]; then
    echo "ОШИБКА: восстановление не выполнено (код $status)."
    echo "База $DB_NAME не изменена: восстановление идёт одной транзакцией и при ошибке откатывается."
    if [ "$api_stopped" -eq 1 ]; then
      if docker compose start api >/dev/null 2>&1; then
        echo "API запущен снова и работает с прежними данными."
      else
        echo "API запустить не удалось: выполните «docker compose start api» и проверьте «docker compose logs api»."
      fi
    fi
    echo "Проверьте файл копии и ключ BACKUP_KEY_FILE, затем повторите: ./scripts/restore.sh <файл>"
  fi
}
trap finish EXIT

started=$(date +%s)

# расшифровка и проверка копии до остановки API: неверный ключ не прерывает работу системы
case "$FILE" in
  *.enc)
    : "${BACKUP_KEY_FILE:?для зашифрованной копии задайте BACKUP_KEY_FILE}"
    openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in "$FILE" -out "$TMP" -pass "file:$BACKUP_KEY_FILE" 2>/dev/null \
      || { echo "Не удалось расшифровать копию: неверный ключ или повреждённый файл"; exit 2; } ;;
  *) cp "$FILE" "$TMP" ;;
esac
docker compose exec -T db pg_restore --list < "$TMP" > /dev/null 2>&1 \
  || { echo "Файл не является резервной копией pg_dump или повреждён"; exit 3; }

docker compose stop api
api_stopped=1

docker compose exec -T db pg_restore -U technoprokat_owner -d "$DB_NAME" --clean --if-exists --no-owner \
  --single-transaction --exit-on-error < "$TMP"

ok=$(docker compose exec -T db psql -U technoprokat_owner -d "$DB_NAME" -tAc \
  "SELECT has_table_privilege('technoprokat_app', 'v_rental_totals', 'SELECT')
      AND NOT has_table_privilege('technoprokat_app', 'rental_settlements', 'UPDATE')")
[ "$ok" = "t" ] || { echo "Права учётной записи приложения после восстановления не совпадают с миграциями"; exit 4; }

docker compose start api
api_stopped=0
echo "Восстановление завершено за $(( $(date +%s) - started )) с"
DB_NAME="$DB_NAME" ./scripts/db-stats.sh
