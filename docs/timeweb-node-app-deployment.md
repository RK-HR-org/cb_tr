# Развёртывание Planner на Timeweb Cloud App Platform

Инструкция рассчитана на Node.js App Platform из корня репозитория. Supabase и база данных Supabase в процессе развёртывания не используются и не изменяются.

## Параметры приложения

| Параметр | Значение |
|---|---|
| Тип приложения | Node.js / Express |
| Директория проекта | корень репозитория (`C:\Projects\cb_tr` локально, `/` в checkout App Platform) |
| Версия Node.js | 22 LTS или новее в пределах совместимой LTS-линейки |
| Пакетный менеджер | npm |
| Команда установки | `npm ci` |
| Команда сборки | `npm run build` |
| Команда запуска | `npm run start:api` |
| Рабочий порт | переменная `PORT`, предоставленная App Platform |
| Адрес прослушивания | `0.0.0.0` |
| HTTPS | завершается на домене/прокси Timeweb; Node-приложение принимает внутренний HTTP-порт |

`server/index.mjs` передаёт `PORT` и `HOST` в HTTP-сервер. Нельзя оставлять `HOST=127.0.0.1` в App Platform: внешний прокси не сможет подключиться к приложению.

## Переменные окружения

Задайте их в настройках App Platform, а не коммитьте файл `.env.server`. Значения, отмеченные `секрет`, должны быть введены только в панели Timeweb.

| Переменная | Значение для текущей тестовой базы |
|---|---|
| `NODE_ENV` | `production` |
| `HOST` | `0.0.0.0` |
| `PORT` | не задавать вручную, использовать значение платформы |
| `DB_HOST` | `e2b50e3a5b1ef073c85ba904.twc1.net` |
| `DB_PORT` | `5432` |
| `DB_NAME` | `planner_test` |
| `DB_USER` | `planner_api` |
| `DB_PASSWORD` | секрет: пароль `planner_api` |
| `DB_SSL` | `true` |
| `DB_SSL_CA` | секрет: PEM CA-сертификат PostgreSQL |
| `DB_SSL_CA_PATH` | пусто, если сертификат передаётся через `DB_SSL_CA` |
| `DB_POOL_MAX` | `5` |
| `DB_IDLE_TIMEOUT_MS` | `30000` |
| `DB_CONNECTION_TIMEOUT_MS` | `10000` |
| `DB_STATEMENT_TIMEOUT_MS` | `30000` |
| `AUTH_LOGIN_ENABLED` | `true` после проверки production-конфигурации |
| `APP_ORIGIN` | точный HTTPS origin приложения, например `https://planner.example.ru` |
| `AUTH_DB_USER` | `planner_auth` |
| `AUTH_DB_PASSWORD` | секрет: пароль `planner_auth` |
| `AUTH_DB_POOL_MAX` | `2` |
| `AUTH_LOGIN_RATE_LIMIT_IP_MAX` | `50` |
| `AUTH_LOGIN_RATE_LIMIT_FAILURE_MAX` | `5` |
| `AUTH_LOGIN_RATE_LIMIT_WINDOW_MS` | `900000` |
| `AUTH_LOGIN_RATE_LIMIT_MAX_ENTRIES` | `10000` |

`DB_SSL_CA` должен содержать полный доверенный PEM-сертификат. Не используйте `DB_SSL=false`: серверный код требует SSL для auth-пула и создаёт соединение с `rejectUnauthorized=true`.

При `NODE_ENV=production` и `AUTH_LOGIN_ENABLED=true` приложение дополнительно требует, чтобы `APP_ORIGIN` был точным HTTPS origin без пути, учётных данных и завершающего `/`. Значение должно совпадать с HTTP-заголовком `Origin` браузера для изменяющих запросов.

## Деплой

1. Подключите репозиторий и выберите ветку с этим коммитом.
2. Укажите настройки из таблицы параметров приложения.
3. Добавьте переменные окружения в панели App Platform. Не загружайте `.env.server` в репозиторий.
4. Выполните deploy. Сначала должна успешно завершиться `npm ci`, затем `npm run build`, после чего запускается `npm run start:api`.
5. После запуска проверьте `GET /api/health`. Проверки базы `db:check*` на production-пуле автоматически не запускаются.
6. После привязки домена задайте его точный HTTPS origin в `APP_ORIGIN` и выполните повторный deploy.

Приложение обслуживает собранный Vue frontend из `dist`, API под `/api`, а все остальные GET-маршруты перенаправляет на `dist/index.html` для SPA-навигации.

## Ограничения текущей версии

- счётчики login rate limit хранятся в памяти одного Node-процесса;
- операции смены пароля и административного управления учётными записями не включены в runtime API, поскольку для них ещё нет согласованных SQL-функций PostgreSQL;
- перед промышленным использованием необходимо отдельно подтвердить, что `req.ip` корректно определяется за прокси Timeweb; `trust proxy` намеренно не включён;
- перед включением `AUTH_LOGIN_ENABLED` необходимо убедиться, что используются production-учётные данные и сертификат CA, а не тестовые значения.
