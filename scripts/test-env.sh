#!/bin/sh
# окружение автотестов: только тестовая база technoprokat_test, рабочая не используется
set -a
. "$(dirname "$0")/../.env"
set +a
export OWNER_DATABASE_URL="postgres://technoprokat_owner:$DB_OWNER_PASSWORD@localhost:${DB_PORT:-55432}/technoprokat_test"
export DATABASE_URL="postgres://technoprokat_app:$APP_DB_PASSWORD@localhost:${DB_PORT:-55432}/technoprokat_test"
unset TRUST_PROXY CORS_ORIGINS
