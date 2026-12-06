# ТехноПрокат

Прокат строительного и электроинструмента: PostgreSQL 16 + API на Express и HTTPS-шлюз nginx (Docker Compose) и мобильное приложение на Expo. Версия 2.0.0, изменения – в [CHANGELOG.md](CHANGELOG.md).

## Документация

- [Инструкция по установке](docs/INSTALL.md) – установка одной командой `./scripts/install.sh`
- [Руководство администратора](docs/ADMIN.md) – база данных, пользователи, копии, обновление, журналы, неисправности
- [Руководство пользователя](docs/USER.md) – работа клиента и менеджера по шагам со снимками экрана

Ниже – краткая ручная установка для разработчика.

## Что нужно

- Docker и Docker Compose v2
- Node.js 22+ (для приложения и автотестов)
- OpenSSL (для сертификата HTTPS)
- Для телефона – приложение Expo Go (телефон и компьютер в одной Wi-Fi сети)

## 1. Настройка

```sh
cp .env.example .env
```

В `.env` заменить все `CHANGE_ME_*`:

```sh
openssl rand -hex 16   # пароли DB_OWNER_PASSWORD и APP_DB_PASSWORD
openssl rand -hex 32   # JWT_SECRET
chmod 600 .env
```

`SEED_PASSWORD` и `SEED_ADMIN_PASSWORD` – пароли учётных записей тестовых данных (не менее 10 символов, разные). Они хранятся только в `.env`.

## 2. Сертификат HTTPS

Из сети API доступен только по HTTPS через шлюз на порту 3443. Сертификат выпускается своим удостоверяющим центром:

```sh
./scripts/gen-cert.sh            # localhost и текущий IP компьютера в сети
./scripts/gen-cert.sh 192.168.1.10   # добавить ещё адрес
```

Файл `certs/ca.crt` нужно один раз установить как доверенный:

- macOS: `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain certs/ca.crt`;
- iPhone: передать `ca.crt` на телефон, установить профиль, затем «Настройки → Основные → Об этом устройстве → Доверие сертификатам» – включить;
- Android: «Настройки → Безопасность → Шифрование и учётные данные → Установить сертификат → Сертификат ЦС».

Ключ `certs/ca.key` не передавать и не коммитить (каталог `certs/` в `.gitignore`). При смене IP компьютера – выпустить сертификат заново и выполнить `docker compose restart proxy`.

## 3. База данных и API

```sh
docker compose up -d --build
```

Поднимаются `db`, `migrate` (применяет миграции и завершается), `api` и `proxy`.
Проверка: `curl --cacert certs/ca.crt https://localhost:3443/api/health` → `{"status":"ok","version":"2.0.0","schema":"007"}`.

Без шифрования API отвечает только на этом компьютере: `http://127.0.0.1:3100`.

## 4. Тестовые данные

Загрузка удаляет все данные базы, поэтому спрашивает подтверждение (имя базы):

```sh
docker compose run --rm migrate node src/seed.js
```

| Роль | Логин | Пароль |
|---|---|---|
| Администратор | admin@technoprokat.local | `SEED_ADMIN_PASSWORD` из `.env` |
| Менеджер | manager1@technoprokat.local | `SEED_PASSWORD` из `.env` |
| Клиент | client1@mail.local | `SEED_PASSWORD` из `.env` |

## 5. Мобильное приложение

```sh
cd app
npm ci
npx expo start
```

- В браузере – клавиша `w` (адрес API по умолчанию `https://localhost:3443`, сертификат должен быть доверенным; разрешённый источник веб-версии задаётся `CORS_ORIGINS` в `.env`).
- На телефоне – отсканировать QR-код в Expo Go. Перед этим в `app/app.json` → `extra.apiUrl` указать адрес шлюза, например `https://192.168.1.10:3443` (этот адрес не коммитить). Адрес без HTTPS приложение принимает только для localhost.

## Тесты и проверки

Автотесты работают только с отдельной базой `technoprokat_test` и отказываются запускаться на рабочей: перед каждым тест-кейсом база очищается.

```sh
./scripts/test-db.sh            # один раз: создать тестовую базу
. ./scripts/test-env.sh
cd api && npm test && npm run lint
cd ../app && npx tsc --noEmit && npx eslint src
```

Тесты сами применяют миграции к тестовой базе и запускают API внутри процесса; даты в тестах считаются от текущего дня. Протокол последнего прогона – `docs/test-run.txt`.

Нагрузочные замеры (база `technoprokat_bench` с 10 000 и 30 000 аренд, около 10 минут):

```sh
. ./scripts/test-env.sh
cd api && npm run bench     # результат – api/bench/results/ГГГГ-ММ-ДД.raw.json
```

## Резервное копирование

```sh
./scripts/backup.sh                                              # копия в backups/
./scripts/restore.sh backups/technoprokat_ГГГГММДД_ЧЧММСС.dump   # восстановление
./scripts/db-stats.sh                                            # число записей для сверки
```

`restore.sh` расшифровывает и проверяет копию до остановки API. Если восстановление не удалось, база остаётся прежней (одна транзакция), API запускается снова, а скрипт выводит причину и порядок действий.

## Обновление с версии 1.x

```sh
./scripts/backup.sh
./scripts/gen-cert.sh
docker compose up -d --build      # migrate применит 006 и 007
```

Добавить в `.env` переменные `HTTPS_PORT`, `CORS_ORIGINS`, `SEED_PASSWORD`, `SEED_ADMIN_PASSWORD` (см. `.env.example`). После обновления все пользователи входят заново. Аренды, возвращённые и закрытые до обновления, сохраняют прежние суммы.

## Остановка

```sh
docker compose down        # данные сохраняются в томе pgdata
docker compose down -v     # удалить и данные
```
