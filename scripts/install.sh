#!/bin/sh
# установка ИС «ТехноПрокат» на чистую машину: проверка окружения, файл .env с новыми секретами,
# сертификат HTTPS, сборка и запуск контейнеров, учётная запись администратора
# использование: ./scripts/install.sh [--demo]   (--demo – загрузить тестовые данные вместо создания администратора)
set -eu
cd "$(dirname "$0")/.."
started=$(date +%s)

fail() { echo "ОШИБКА: $*"; exit 1; }
step() { echo; echo "==> $*"; }

step "Проверка окружения"
command -v docker >/dev/null || fail "не найден Docker (нужен Docker 24 и выше)"
docker compose version >/dev/null 2>&1 || fail "не найден Docker Compose v2"
command -v openssl >/dev/null || fail "не найден OpenSSL"
docker info >/dev/null 2>&1 || fail "Docker не запущен"
echo "Docker $(docker version --format '{{.Server.Version}}'), $(docker compose version --short | sed 's/^/Compose /'), $(openssl version)"

step "Файл конфигурации .env"
if [ -f .env ]; then
  echo ".env уже есть – оставлен без изменений"
else
  secret() { openssl rand -hex "$1"; }
  sed -e "s/CHANGE_ME_owner_password/$(secret 16)/" \
      -e "s/CHANGE_ME_app_password/$(secret 16)/" \
      -e "s/CHANGE_ME_jwt_secret/$(secret 32)/" \
      -e "s/CHANGE_ME_seed_password/Seed-$(secret 6)/" \
      -e "s/CHANGE_ME_seed_admin_password/Admin-$(secret 6)/" \
      .env.example > .env
  # порты и имя проекта можно задать заранее, например для второй копии на том же сервере
  for var in COMPOSE_PROJECT_NAME DB_PORT API_PORT HTTPS_PORT EDGE_NET; do
    val=$(printenv "$var" || true)
    [ -n "$val" ] || continue
    grep -v "^$var=" .env > .env.tmp || true
    mv .env.tmp .env
    echo "$var=$val" >> .env
  done
  chmod 600 .env
  echo "Создан .env со случайными паролями и секретом JWT"
fi
grep -q CHANGE_ME .env && fail "в .env остались значения CHANGE_ME_*"
set -a; . ./.env; set +a

step "Сертификат HTTPS"
if [ -f certs/server.crt ]; then echo "Сертификат уже выпущен"; else ./scripts/gen-cert.sh; fi

step "Сборка и запуск контейнеров (db, migrate, api, proxy)"
docker compose up -d --build

step "Проверка работоспособности"
port=${HTTPS_PORT:-3443}
i=0
until curl -sf --cacert certs/ca.crt "https://localhost:$port/api/health" > /tmp/technoprokat_health.$$ 2>/dev/null; do
  i=$((i + 1)); [ $i -gt 60 ] && fail "API не ответил за 2 минуты: docker compose logs api"
  sleep 2
done
echo "Ответ API: $(cat /tmp/technoprokat_health.$$)"
rm -f /tmp/technoprokat_health.$$

if [ "${1:-}" = "--demo" ]; then
  step "Тестовые данные"
  docker compose run --rm -T migrate node src/seed.js --confirm=technoprokat
  echo "Пароли тестовых учётных записей – SEED_PASSWORD и SEED_ADMIN_PASSWORD в .env"
else
  step "Учётная запись администратора"
  tty=-T; [ -t 0 ] && tty=
  docker compose run --rm $tty -e ADMIN_EMAIL -e ADMIN_NAME -e ADMIN_PASSWORD migrate node src/create-admin.js
fi

echo
echo "Готово за $(( $(date +%s) - started )) с. API: https://localhost:$port (сертификат УЦ: certs/ca.crt)"
