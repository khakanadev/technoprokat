#!/bin/sh
# отдельная база для автотестов: тесты очищают её перед каждым тест-кейсом
set -eu
cd "$(dirname "$0")/.."
docker compose exec -T db psql -U technoprokat_owner -d postgres -v ON_ERROR_STOP=1 -tAc \
  "SELECT 1 FROM pg_database WHERE datname = 'technoprokat_test'" | grep -q 1 \
  || docker compose exec -T db psql -U technoprokat_owner -d postgres -v ON_ERROR_STOP=1 -qc "CREATE DATABASE technoprokat_test"
echo "Тестовая база technoprokat_test готова"
