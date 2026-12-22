# Безопасный перенос данных Supabase → Timeweb PostgreSQL

Подготовлен скрипт `scripts/migrate-supabase-data.ps1`. По умолчанию он выполняет только dry-run и не открывает соединения. Реальный импорт требует явного `-Execute` и фразы подтверждения.

## Перед запуском

1. Подготовьте новую пустую целевую базу `planner_test` или отдельную миграционную базу. Скрипт не смешивает данные и не очищает существующую базу.
2. Установите `pg_dump` и `psql` из PostgreSQL client tools.
3. Задайте только в текущей сессии PowerShell:

```powershell
$env:SUPABASE_DATABASE_URL = '<Supabase database connection string>'
$env:TIMEWEB_DATABASE_URL = '<Timeweb database connection string>'
```

Значения не сохраняются в репозитории и не выводятся скриптом.

## Dry-run

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\migrate-supabase-data.ps1
```

## Исполнение после отдельного подтверждения

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\migrate-supabase-data.ps1 `
  -Execute -ConfirmPhrase MIGRATE_SUPABASE_TO_TIMEWEB
```

Скрипт:

- экспортирует только схемы `public` и `auth` через `pg_dump --data-only`;
- не изменяет источник Supabase;
- переносит значения всех столбцов, включая UUID, внешние ключи и bcrypt-хеши `auth.users`;
- переносит значения последовательностей из dump;
- проверяет, что целевая база называется `planner_test`;
- отказывается работать с непустой целевой базой без явного `-AllowExistingTarget`;
- выполняет импорт через `psql --single-transaction --set=ON_ERROR_STOP=1`;
- удаляет временный dump в `finally`.

`-AllowExistingTarget` не выполняет merge и не удаляет существующие строки. При конфликте ключей транзакция завершается ошибкой. Для уже заполненной тестовой базы безопаснее создать отдельную пустую целевую базу или выполнить отдельный согласованный план cutover.

Финальный перенос не запускался.
