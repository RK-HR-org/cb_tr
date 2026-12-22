# Технический аудит миграции Supabase → PostgreSQL Timeweb + Node.js/Express

Дата аудита: 2026-12-22  
Объём: исходники `src`, `scripts`, `supabase`, `docs`, `package.json` и типы БД. Аудит read-only: исходная бизнес-логика, зависимости и конфигурация не изменялись.

Секреты, токены, пароли и значения переменных окружения в отчёт не включены.

## 1. Архитектура проекта

### Используемые технологии

- Frontend: Vue 3, TypeScript 5.9, Vite 8, Vue Router, Pinia.
- UI/визуализация: Naive UI, Tailwind CSS 4, ECharts, FullCalendar, Vue Gantt, XLSX.
- Доступ к БД/Auth: `@supabase/supabase-js` 2.x; клиентский `createClient<Database>`.
- База: Supabase PostgreSQL, REST/PostgREST через Supabase JS, RLS.
- Серверные функции Supabase: Deno Edge Functions `manage-trainer-auth` и `manage-account`.
- Схема БД и серверная логика: SQL-миграции в `supabase/migrations`.
- Целевой вариант миграции потребует отдельного Node.js + Express API, драйвера PostgreSQL и серверного слоя авторизации.

### Структура директорий

| Каталог | Назначение |
|---|---|
| `src/app`, `src/router`, `src/main.ts` | Инициализация приложения, маршрутизация и guards |
| `src/pages`, `src/views` | Композиция страниц и legacy-view реализация экранов |
| `src/features`, `src/widgets` | Пользовательские сценарии и крупные UI-блоки |
| `src/entities/*/api` | Предметные API-слои: trainer, project, activity, approvals, calendar и др. |
| `src/entities/*/model` | Типы и формы предметных сущностей |
| `src/entities/auth`, `src/stores/auth.ts` | Auth API, профиль и состояние сессии |
| `src/shared/api/supabase` | Supabase client, database types, экспорт клиента |
| `src/composables/useSupabaseTable.ts` | Общий composable для таблиц/справочников |
| `supabase/migrations` | Воспроизводимая схема, RLS, функции PostgreSQL и RPC |
| `supabase/functions` | Edge Functions для операций Auth, требующих service role |
| `scripts` | Одноразовые/административные скрипты Auth |
| `public`, `src/assets` | Статические ресурсы |

### Основные компоненты и сервисы

Приложение разделено на API-слои сущностей, однако эти API-слои сейчас являются клиентскими и напрямую вызывают Supabase. UI согласно `docs/architecture.md` не должен импортировать Supabase напрямую. Ключевые функциональные области: авторизация, тренеры, проекты/справочники, активности и Gantt, заявки на согласование изменений, материалы проектов, производственный календарь, нормы работы, административные события и расписания программ.

### Supabase-модули и файлы

- `src/shared/api/supabase/client.ts:1-11` — чтение `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, создание клиента.
- `src/shared/api/supabase/index.ts:1` и `src/supabase.ts:1-2` — экспорты клиента.
- `src/shared/api/supabase/database.types.ts:335-526+` — типизированные таблицы, view и функции.
- `src/entities/*/api/*.ts` — все прикладные REST/RPC вызовы.
- `src/entities/auth/api/auth.api.ts:20-29` — вызовы Edge Functions; `:40-79` — Auth client.
- `supabase/functions/manage-trainer-auth/index.ts` — создание, сброс и блокировка учётных записей тренеров.
- `supabase/functions/manage-account/index.ts` — смена собственного логина/пароля.
- `scripts/migrate-trainer-auth.mjs`, `scripts/provision-trainer-credentials.mjs` — service-role операции миграции/выдачи учётных данных.
- `supabase/config.toml`, `docs/supabase-cli-setup.md`, `docs/supabase-auth-setup.md` — инфраструктурная документация Supabase.

## 2. Обращения к таблицам Supabase

Обозначения ролей: **A** — администратор, **T** — тренер, **AT** — оба авторизованных типа, **S** — служебный/admin-скрипт или Edge Function. Роль определяется сейчас Supabase JWT/RLS и проверками в RPC/Edge Functions; при переносе это должно стать серверной авторизацией.

Найден один прямой вызов `upsert()` для `work_norm_settings`; остальные условные `update`/`insert` остаются двумя отдельными операциями.

### Реестр обращений

| Таблица/объект | Операции | Используемые столбцы, фильтры, сортировки и связи | Файлы и строки | Назначение/роль |
|---|---|---|---|---|
| `trainers` | SELECT, INSERT, UPDATE, DELETE | SELECT: `id, full_name, city_id, division_id, login, auth_user_id` через `TRAINER_FIELDS`, либо `id, full_name`/`id`; фильтры `id`, сортировка API сущности. Writes — поля тренера и `auth_user_id`; dynamic dictionary `*`, `id`, payload. Связи: города/дивизионы, события и активности. | `src/entities/trainer/api/trainer.api.ts:31-64`; `:84`; `src/entities/analytics/api/analytics.api.ts:15,33`; `src/entities/admin-calendar-event/api/admin-calendar-event.api.ts:84`; `src/entities/production-calendar/api/production-calendar.api.ts:103`; `src/entities/dictionary/api/dictionary.api.ts:23,36,46`; `scripts/migrate-trainer-auth.mjs:31,70`; `scripts/provision-trainer-credentials.mjs:81,115,138`; Edge Functions `manage-trainer-auth/index.ts:81,95,124,149,177`; `manage-account/index.ts:139,155,178` | Карточки тренеров, справочные списки, связи с Auth; A для CRUD, AT для чтения, S для provisioning/Auth. |
| `roles` | SELECT; INSERT/UPDATE/DELETE через dynamic dictionary | `id,name` и `name` сортировка; dynamic `*`, `id`, payload. | `src/entities/activity/api/activity.api.ts:89`; `src/entities/analytics/api/analytics.api.ts:14,36`; `src/entities/dictionary/api/dictionary.api.ts:23,36,46` | Роли активностей и справочник; AT чтение, A CRUD. |
| `project_types` | SELECT; INSERT/UPDATE/DELETE dynamic | `id,name` сортировка; analytics `*` head/count; dynamic `*`, `id`, payload. | `src/entities/activity/api/activity.api.ts:79`; `src/entities/project/api/project.api.ts:82`; `src/entities/analytics/api/analytics.api.ts:17,35`; `src/entities/dictionary/api/dictionary.api.ts:23,36,46` | Типы проектов; AT чтение, A CRUD. |
| `project_names` | SELECT, INSERT, UPDATE, DELETE | Основные поля: `id,name,audit_index,weight,status_code,project_type_id,parent_project_id,module_position,is_in_application_campaign`, в activity также self-join `parent_project:project_names!parent_project_id(name)`; сортировки `id`, `name`, `parent_project_id`, `module_position`; dynamic `*`, `id`, payload. | `src/entities/project/api/project.api.ts:71,92`; `src/entities/activity/api/activity.api.ts:81-88`; `src/entities/analytics/api/analytics.api.ts:18`; `src/entities/production-calendar/api/production-calendar.api.ts:105`; `src/entities/dictionary/api/dictionary.api.ts:10-25,36,46` | Справочник проектов/иерархия модулей; AT чтение, A CRUD. |
| `activity_types` | SELECT; INSERT/UPDATE/DELETE dynamic не используются напрямую в найденных вызовах | `id,name`, `is_active=true`, сортировка `name`; dynamic dictionary не включает эту таблицу. | `src/entities/activity/api/activity.api.ts:90` | Справочник типов активностей; AT чтение. |
| `delivery_formats` | SELECT; INSERT/UPDATE/DELETE не найдены | `id,name`, `is_active=true`, сортировка `name`. | `src/entities/activity/api/activity.api.ts:91` | Форматы проведения активностей; AT чтение. |
| `recurrence_types` | SELECT; INSERT/UPDATE/DELETE не найдены | `id,name`, `is_active=true`, сортировка `name`. | `src/entities/activity/api/activity.api.ts:92` | Варианты повторения; AT чтение. |
| `trainer_projects` | SELECT, INSERT, UPDATE, DELETE | Полный activity/list payload: `id, trainer_id, approval_status, project_type_id, project_main_id, project_sub, role_id, activity_type_id, delivery_format_id, recurrence_type_id, start/end_datetime, start/end_date, event_group_id, source_*`, `is_duplicate`, `task_desc`, `comments`; filters `id`, `trainer_id`, `event_group_id`; сортировка `id`; analytics select/count. | `src/entities/activity/api/activity.api.ts:115-127,201-219,344-480,512,550-560`; `src/entities/analytics/api/analytics.api.ts:16,34,37`; `src/entities/certification/api/certification.api.ts:77` косвенная view-связь | Активности тренеров, группы участников и дублирование; A — полный CRUD, T — собственная строка/разрешённые операции; часть trainer-изменений должна идти через RPC approval flow. |
| `activity_change_requests` | SELECT | Все поля запроса (`id, trainer_id, trainer_project_id, change_type, status, proposed_payload, previous_payload, submitted_at, reviewed_at, reviewed_by, review_notes, result_trainer_project_id`) плюс связь `trainers(full_name)`; filters `status='pending'`, `trainer_id`, `id`; сортировка `submitted_at desc`. | `src/entities/activity-approval/api/activity-approval.api.ts:31-64` | Очередь изменений активностей: A просматривает/считает, T читает свои pending/rejected. Изменения выполняются RPC. |
| `trainer_effective_project_access` (view) | SELECT | `project_id` (и view-поля `trainer_id, granted_by_project_id, certification_id`); используется для доступов. | `src/entities/certification/api/certification.api.ts:77` | Эффективный доступ тренера к проекту; T/серверная логика. Это view, не базовая таблица. |
| `certification_statuses` | SELECT | `code,name,grants_access`. | `src/entities/certification/api/certification.api.ts:30` | Справочник статусов сертификации; AT чтение. |
| `trainer_certifications` | SELECT, INSERT, UPDATE, DELETE | `CERTIFICATION_FIELDS` (идентификатор, `trainer_id`, `project_id`, `status_code`, даты действия, `notes`, timestamps), filters `trainer_id/project_id/id`; conditional update/insert; delete `id`. | `src/entities/certification/api/certification.api.ts:42-71` | Сертификации тренеров; A CRUD, T чтение по своей области. |
| `material_types` | SELECT | `code,name`. | `src/entities/project-material/api/project-material.api.ts:26` | Справочник типов материалов; AT чтение. |
| `material_statuses` | SELECT | `code,name`. | `src/entities/project-material/api/project-material.api.ts:36` | Справочник статусов материалов; AT чтение. |
| `project_materials` | SELECT, INSERT, UPDATE, DELETE | `MATERIAL_FIELDS`: `id, project_id, type_code, status_code, title, location, description, created_at, updated_at`; filter `project_id`/`id`; conditional update/insert; delete `id`. | `src/entities/project-material/api/project-material.api.ts:48-72` | Материалы проекта; A CRUD, AT чтение по доступу. |
| `locations` | SELECT; INSERT/UPDATE/DELETE dynamic | `id,name,is_active`; filter active or current id; order `name`; dictionary `*`, `id`, payload. | `src/entities/admin-calendar-event/api/admin-calendar-event.api.ts:34-40`; `src/entities/dictionary/api/dictionary.api.ts:23,36,46` | Места административных событий; AT чтение, A CRUD. |
| `cities` | SELECT; INSERT/UPDATE/DELETE dynamic | `id,name`; dynamic `*`, `id`, payload. | `src/entities/trainer/api/trainer.api.ts:72`; `src/entities/dictionary/api/dictionary.api.ts:23,36,46` | Справочник городов тренеров; AT чтение, A CRUD. |
| `divisions` | SELECT; INSERT/UPDATE/DELETE dynamic | `id,name`; dynamic `*`, `id`, payload. | `src/entities/trainer/api/trainer.api.ts:82`; `src/entities/dictionary/api/dictionary.api.ts:23,36,46` | Организационные подразделения; AT чтение, A CRUD. |
| `directions` | SELECT; INSERT/UPDATE/DELETE dynamic | `id,name` (project API); dynamic `*`, `id`, payload. | `src/entities/project/api/project.api.ts:132`; `src/entities/dictionary/api/dictionary.api.ts:23,36,46` | Направления проекта; A CRUD, AT чтение. |
| `project_statuses` | SELECT | `code,name`. | `src/entities/project/api/project.api.ts:102` | Статусы проектов; AT чтение. |
| `project_delivery_formats` | SELECT | `code,name`. | `src/entities/project/api/project.api.ts:112` | Форматы поставки проекта; AT чтение. |
| `annual_budget_items` | SELECT; INSERT/UPDATE/DELETE dynamic | `id,name`; dynamic `*`, `id`, payload. | `src/entities/project/api/project.api.ts:122`; `src/entities/dictionary/api/dictionary.api.ts:23,36,46` | Статьи годового бюджета; A CRUD, AT чтение. |
| `production_calendar_days` | SELECT, INSERT, UPDATE, DELETE | `id,event_date,day_type,name,created_at,updated_at`; filters date/id, conditional update/insert, delete id; сортировка по дате. | `src/entities/production-calendar/api/production-calendar.api.ts:25-56` | Производственный календарь; A CRUD, AT чтение. |
| `work_norm_settings` | SELECT, UPSERT | `year,training_days_per_trainer_week,created_at,updated_at`; filter `year`; upsert key is `year`, payload sets `training_days_per_trainer_week`, `updated_at`. | `src/entities/production-calendar/api/production-calendar.api.ts:63-90` | Нормативы работы; A read/save, без отдельного delete в клиенте. |
| `admin_calendar_events` | SELECT, INSERT, UPDATE, DELETE | `EVENT_FIELDS/EVENT_LIST_FIELDS` включают идентификаторы серии/расписания, project/activity/delivery/recurrence/location ids, `title`, required count, date/datetime, recurrence, description/comments, timestamps; filters `id`, `series_id`; sort start/id; insert rows `.select('id')`. | `src/entities/admin-calendar-event/api/admin-calendar-event.api.ts:52-68,107-110,292-318,358`; `src/entities/program-schedule/api/program-schedule.api.ts:132` | Административные события, серии и календарь; A полный CRUD, T чтение назначенных событий через RLS. |
| `admin_calendar_event_trainers` | SELECT; INSERT/UPDATE/DELETE косвенно через RPC | `event_id,trainer_id`, filter `event_id`; name mapping joins with `trainers`. | `src/entities/admin-calendar-event/api/admin-calendar-event.api.ts:72-84`; запись через RPC `:328` | Назначения тренеров на события; A, T чтение назначенных. |
| `program_schedules`, `program_schedule_modules` | Прямой `.from()` не найден; запись/пересчёт через RPC | Сущности программы/модулей передаются JSON в `save_program_schedule`; события читаются из `admin_calendar_events`. | `src/entities/program-schedule/api/program-schedule.api.ts:118,131-133` | Планирование программы и модулей; A. |

### Динамические обращения

`src/entities/dictionary/api/dictionary.api.ts:9-49` принимает `DictionaryTable`, а не имя из пользовательского ввода. Разрешённый union: `trainers`, `roles`, `project_types`, `project_names`, `activity_types`, `delivery_formats`, `recurrence_types`, `locations`, `cities`, `divisions`, `directions`, `annual_budget_items`. Для всех этих значений выполняются динамические SELECT/UPDATE/INSERT/DELETE; фактически UI использует также безопасные типы payload. При переносе этот whitelist должен остаться на сервере, а не доверяться клиенту.

## 3. Вызовы RPC

| Функция | Параметры | Результат | Назначение и роль | Клиентские строки / SQL-источник |
|---|---|---|---|---|
| `list_gantt_activities_with_location` | `p_from`, `p_to` (text); постранично `.range(offset, offset+pageSize-1)` | Набор строк Gantt: activity/trainer/project/reference fields плюс location | Единая серверная выборка Gantt с joins; A/T по RLS/проверкам | `src/entities/activity/api/activity.api.ts:318-324`; `supabase/migrations/202612180003_add_location_to_gantt_rpc_safe.sql:4-39` |
| `save_trainer_activity` | `p_record_id`, `p_trainer_id`, `p_participant_ids bigint[]`, `p_can_manage_participants`, `p_payload jsonb` | `void` | Атомарное создание/обновление активности и участников, проверки прав; T/A | `src/entities/activity/api/activity.api.ts:385-391`; последняя версия SQL: `202609090001_activity_change_requests.sql:405-...` с последующими версиями `202608270001/002` |
| `submit_trainer_activity_change` | `p_change_type`, `p_trainer_project_id`, `p_payload jsonb` | `bigint` / id заявки или null | T отправляет create/update/delete на согласование | `src/entities/activity-approval/api/activity-approval.api.ts:21-27`; `202609090001_activity_change_requests.sql:100-107` |
| `count_pending_activity_change_requests` | нет | `bigint` | Считает pending; результат зависит от `is_admin()` | `src/entities/activity-approval/api/activity-approval.api.ts:40-43`; `202609090001_activity_change_requests.sql:387-401` |
| `approve_activity_change` | `p_request_id bigint` | `void` | A подтверждает заявку и применяет payload к активности | `src/entities/activity-approval/api/activity-approval.api.ts:69-74`; финальная замена `202609160001_fix_delete_activity_approval.sql:3-...` |
| `reject_activity_change` | `p_request_id bigint`, `p_notes text|null` | `void` | A отклоняет заявку с примечанием | `src/entities/activity-approval/api/activity-approval.api.ts:76-81`; `202609090001_activity_change_requests.sql:341-347` |
| `save_project_card` | `p_project_id`, `p_payload jsonb`, `p_direction_ids bigint[]` | `bigint` id проекта | Транзакционно сохраняет карточку проекта и связи направлений; A | `src/entities/project/api/project.api.ts:145`; финальные варианты миграций `202608120010`, `202608180002`, `202608240004`, `202608130001` |
| `save_program_schedule` | `p_program_project_id`, `p_start_date`, `p_gap_value`, `p_gap_unit`, `p_calendar_mode`, `p_modules jsonb` | `bigint` id schedule | Сохраняет расписание, модули и связанные события; A | `src/entities/program-schedule/api/program-schedule.api.ts:118`; `202608180001_add_program_module_scheduling.sql:63-71` |
| `sync_admin_calendar_event_trainers` | `p_event_ids bigint[]`, `p_trainer_ids bigint[]` | `void` | Синхронизирует таблицу назначений, обычно с перерасчётом связанных activity; A | `src/entities/admin-calendar-event/api/admin-calendar-event.api.ts:328`; финальная security-definer версия `202608240003_fix_admin_calendar_rpc_rls.sql:3-10` |
| `delete_admin_calendar_event_future_series` | `p_event_id bigint`, `p_now timestamptz` | `integer` | Удаляет будущие элементы серии и связанные записи; A | `src/entities/admin-calendar-event/api/admin-calendar-event.api.ts:337-341`; SQL `202608240003...:120-126` |
| `delete_admin_calendar_events` | `p_event_ids bigint[]` | `integer` | Каскадное удаление событий/назначений/связанных activity; A | `src/entities/admin-calendar-event/api/admin-calendar-event.api.ts:343-350`; SQL `202608240003...:97-105` |

Не найдено клиентских вызовов RPC для `list_gantt_activities` без location, хотя функция присутствует в типах/истории миграций; активный клиент вызывает `list_gantt_activities_with_location`.

## 4. Авторизация

### Клиент

- Вход: `src/entities/auth/api/auth.api.ts:34-55` — `supabase.auth.signInWithPassword`, login преобразуется в synthetic email через `toAuthEmail`; при отсутствии профиля выполняется sign out.
- Выход: `:58-61` — `supabase.auth.signOut`.
- Получение текущей сессии: `:63-67` — `supabase.auth.getSession`; refresh/хранение сессии делегированы Supabase client.
- Обработчик состояния: `:73-79` — `supabase.auth.onAuthStateChange`, преобразование session user в `AppProfile`; `src/stores/auth.ts:38` подписывается на него и закрывает subscription при остановке.
- Профиль/роль: `src/entities/auth/lib/map-profile.ts` читает user metadata/app metadata; `src/entities/auth/api/auth.api.ts:69-70` маппит session. Роутер использует профиль и role для определения рабочей области.
- `trainer_id`: берётся из metadata профиля; серверная база также содержит `auth_trainer_id()` в `supabase/migrations/202608240001_add_auth_fields.sql:35+`, который читает JWT `app_metadata.trainer_id`.
- Создание Auth пользователя тренеру: клиент `:82-100` вызывает Edge Function `manage-trainer-auth` с `{action:'create', trainer_id, login, password}`.
- Сброс пароля тренера: `:102-114`, action `reset_password`.
- Блокировка тренера: `:116-118`, action `disable`.
- Смена собственного пароля: `:138-157`, Edge Function `manage-account`, action `change_password`; текущий пароль проверяется повторным `signInWithPassword` внутри Edge Function.
- Смена собственного логина: `:159-175`, action `change_login`; проверяется текущий пароль и обновляются email/metadata.

### Edge Functions и Admin API

`supabase/functions/manage-trainer-auth/index.ts`:

- `:56` — `userClient.auth.getUser()` проверяет вызывающего пользователя.
- `:81-95,149-177` — чтение `trainers` и проверка `auth_user_id`/тренера.
- `:105` — `adminClient.auth.admin.createUser`; `:124` — rollback `deleteUser`.
- `:158` — `admin.updateUserById` для сброса пароля; `:186` — `ban_duration` для disable.

`supabase/functions/manage-account/index.ts`:

- `:49` — verify current password через `auth.signInWithPassword`.
- `:77` — `userClient.auth.getUser()`.
- `:109` — `admin.updateUserById` для пароля; `:139-178` — чтение/обновление `trainers` и смена Auth email/metadata.

Скрипты:

- `scripts/migrate-trainer-auth.mjs:52,79` — service-role создание Auth users и rollback delete; `:30-70` — чтение/обновление `trainers`.
- `scripts/provision-trainer-credentials.mjs:107,122,146` — service-role reset/create/delete; `:80-138` — синхронизация `trainers`.

### Не найдено

Прямых вызовов `supabase.auth.refreshSession`, `setSession`, password recovery (`resetPasswordForEmail`), client-side `updateUser` и client-side `admin` API не найдено. Обновление сессии, refresh token и JWT storage выполняет Supabase client автоматически. При переносе refresh/revocation/cookie-политику нужно спроектировать явно.

## 5. Дополнительные зависимости

| Область | Результат аудита |
|---|---|
| Supabase Realtime | Вызовов `channel`, `on`, `subscribe`, `removeChannel` не найдено. Realtime не используется. |
| Supabase Storage | Вызовов `supabase.storage`, bucket/upload/download не найдено. Файловое хранилище Supabase не используется. |
| Edge Functions | Используются две: `manage-trainer-auth` и `manage-account`; вызываются через `supabase.functions.invoke` из `src/entities/auth/api/auth.api.ts:20-31`. |
| Прямые HTTP к Supabase | Отдельных `fetch`/axios URL Supabase не найдено. HTTP выполняет Supabase JS client и `functions.invoke`. |
| Переменные окружения | Клиент читает `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` в `src/shared/api/supabase/client.ts:4-8`. Скрипты используют `SUPABASE_URL`/fallback `VITE_SUPABASE_URL` и `SUPABASE_SERVICE_ROLE_KEY`; Edge Functions читают `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`. В отчёт не включены значения. |
| Supabase Admin API | Используется в двух Edge Functions и двух скриптах через `auth.admin.createUser`, `updateUserById`, `deleteUser`. Service-role ключ должен остаться только на сервере при миграции. |

## 6. Итоговая сводка

| Объект базы данных | SELECT | INSERT | UPDATE | DELETE | UPSERT | RPC | Назначение |
|---|---:|---:|---:|---:|---:|---:|---|
| `trainers` | ✓ | ✓ | ✓ | ✓ | — | — | Тренеры и связь с Auth |
| `roles` | ✓ | ✓ | ✓ | ✓ | — | — | Роли активностей |
| `project_types` | ✓ | ✓ | ✓ | ✓ | — | — | Типы проектов |
| `project_names` | ✓ | ✓ | ✓ | ✓ | — | — | Проекты/модули |
| `activity_types` | ✓ | — | — | — | — | — | Типы активностей |
| `delivery_formats` | ✓ | — | — | — | — | — | Форматы проведения |
| `recurrence_types` | ✓ | — | — | — | — | — | Повторяемость |
| `trainer_projects` | ✓ | ✓ | ✓ | ✓ | — | `save_trainer_activity` | Активности и участники |
| `activity_change_requests` | ✓ | — | — | — | — | 4 approval RPC | Согласование изменений |
| `trainer_effective_project_access` | ✓ | — | — | — | — | — | View доступов |
| `certification_statuses` | ✓ | — | — | — | — | — | Статусы сертификации |
| `trainer_certifications` | ✓ | ✓ | ✓ | ✓ | — | — | Сертификации тренеров |
| `material_types` | ✓ | — | — | — | — | — | Типы материалов |
| `material_statuses` | ✓ | — | — | — | — | — | Статусы материалов |
| `project_materials` | ✓ | ✓ | ✓ | ✓ | — | — | Материалы проектов |
| `locations` | ✓ | ✓ | ✓ | ✓ | — | — | Места событий |
| `cities` | ✓ | ✓ | ✓ | ✓ | — | — | Города |
| `divisions` | ✓ | ✓ | ✓ | ✓ | — | — | Подразделения |
| `directions` | ✓ | ✓ | ✓ | ✓ | — | `save_project_card` косвенно | Направления проектов |
| `project_statuses` | ✓ | — | — | — | — | `save_project_card` косвенно | Статусы проектов |
| `project_delivery_formats` | ✓ | — | — | — | — | — | Форматы поставки |
| `annual_budget_items` | ✓ | ✓ | ✓ | ✓ | — | `save_project_card` косвенно | Бюджетные статьи |
| `production_calendar_days` | ✓ | ✓ | ✓ | ✓ | — | `save_program_schedule` косвенно | Производственный календарь |
| `work_norm_settings` | ✓ | — | — | — | ✓ | — | Нормы работы |
| `admin_calendar_events` | ✓ | ✓ | ✓ | ✓ | — | 3 calendar RPC | Административный календарь |
| `admin_calendar_event_trainers` | ✓ | —* | —* | —* | — | `sync_admin_calendar_event_trainers` | Назначения тренеров |
| `program_schedules` | — | — | — | — | — | `save_program_schedule` | Расписания программ |
| `program_schedule_modules` | — | — | — | — | — | `save_program_schedule` | Модули расписаний |

`*` Для `admin_calendar_event_trainers` прямых client writes не найдено; запись, обновление и удаление выполняются внутри `sync_admin_calendar_event_trainers`.

## Потенциальные сложности миграции

1. **Auth и идентичность.** Сейчас логин моделируется через email вида `@cb-tr.local`, профиль/роль/trainer_id находятся в Supabase Auth metadata, а RLS-функции (`auth_role`, `auth_trainer_id`, `is_admin`, `is_authenticated_app_user`) зависят от JWT. Нужно выбрать JWT/session модель Express, формат claims, хранение refresh token и безопасный password hashing/сброс.
2. **RLS → server authorization.** Нельзя просто открыть PostgreSQL из браузера. Все запросы должны идти через Express; проверки A/T, собственных записей, assigned events и approval flow нужно перенести в middleware/service layer или PostgreSQL security functions.
3. **RPC — транзакционная бизнес-логика.** `save_project_card`, `save_program_schedule`, `save_trainer_activity`, approval RPC и calendar RPC не являются простыми CRUD. Они меняют несколько таблиц, проверяют роли, создают/удаляют связанные строки и требуют транзакций с эквивалентным поведением.
4. **Версии функций.** Одни и те же функции многократно переопределяются миграциями. При миграции нужно исполнять миграции в порядке и зафиксировать именно итоговую сигнатуру/тело, особенно для `save_trainer_activity`, `save_project_card`, `list_gantt_activities`.
5. **PostgREST nested select.** Клиент использует вложенный select/self-join (`parent_project:project_names!parent_project_id`, `trainers(full_name)`). В Express нужно явно реализовать SQL JOIN и DTO, включая сортировку/null ordering.
6. **Динамический справочник.** `from(table)` принимает union из 12 таблиц. На сервере нужен whitelist маршрутов/таблиц и отдельная валидация полей; нельзя прокидывать имя таблицы и произвольный payload напрямую в SQL.
7. **Семантика дат и серии.** Calendar RPC используют `date`, `timestamptz`, локальные даты, series_id и `p_now`; необходимо сохранить timezone, null ordering, расчёт будущих элементов и каскадное удаление.
8. **View и каскады.** `trainer_effective_project_access` и foreign keys/ON DELETE поведение должны быть воссозданы в PostgreSQL Timeweb либо заменены серверным запросом с тем же результатом.
9. **Клиентский контракт.** После появления Express API нужно заменить Supabase JS calls на HTTP API, сохранить формы/DTO, обработку ошибок, pagination Gantt и кеш invalidation.
10. **Операционные различия.** Supabase автоматически предоставляет REST, Auth, JWT signing, refresh, Edge runtime и секреты. На Timeweb нужно самостоятельно настроить TLS/reverse proxy, CORS, rate limiting, secrets, migrations, backups, logging, health checks и deployment.

## Операции, которые обязательно требуют реализации на сервере

- Весь доступ к PostgreSQL и все текущие `.from()`/RPC вызовы из браузера.
- Sign-in/sign-out/session refresh, password reset policy, смена пароля/логина.
- Создание/сброс/блокировка Auth тренера и связь `trainers.auth_user_id`.
- Определение роли и `trainer_id`, guards для A/T, проверка назначенных событий и собственных активностей.
- `save_trainer_activity`, `submit_trainer_activity_change`, `approve_activity_change`, `reject_activity_change`, `count_pending_activity_change_requests`.
- `save_project_card`, включая связи `project_direction_links`.
- `save_program_schedule` и генерация/синхронизация `admin_calendar_events`/`program_schedule_modules`.
- `sync_admin_calendar_event_trainers`, `delete_admin_calendar_events`, `delete_admin_calendar_event_future_series`.
- Gantt list с JOIN-ами и постраничной выдачей.
- Безопасный whitelist/CRUD для dynamic dictionary.

## Рекомендуемый порядок следующего этапа

1. Зафиксировать итоговую схему PostgreSQL и выполнить миграции/проверку данных.
2. Спроектировать Auth/JWT или server-side session и матрицу A/T permissions.
3. Реализовать Express API по bounded contexts: auth, trainers, dictionaries, projects, activities, approvals, calendar, schedules.
4. Перенести RPC в транзакционные service/repository методы с интеграционными тестами на каждый сценарий.
5. Только после этого заменить клиентский Supabase adapter на HTTP adapter и удалить прямой доступ браузера к Supabase.

## Результаты этапа 3.3: конкурентные операции сессий

Проверка выполнена на тестовой базе PostgreSQL Timeweb. Диагностический скрипт создал временные учётные записи с префиксом `concurrency_test_`, проверил их атрибуты и после завершения удалил созданные записи.

Результаты конкурентных сценариев:

| Сценарий | Результат | Фактическое ожидание блокировки | Блокирующие процессы |
|---|---:|---:|---:|
| Смена пароля начинается раньше авторизации со старым паролем | PASS | 1013 ms | 1 |
| Авторизация начинается раньше смены пароля и массового отзыва сессий | PASS | 1193 ms | 1 |
| Проверка сессии начинается во время незавершённого массового отзыва | PASS | 784 ms | 1 |

Итог: `passed=3; failed=0; total=3`. Наличие блокировок подтверждено через `pg_blocking_pids()`, а не только по длительности выполнения. Проверены недействительность старых паролей и отозванных токенов. Временные пользователи очищены.

## Результаты проверки границ полномочий сессий

Обновлённая модель безопасности PostgreSQL проверена на тестовой базе Timeweb:

- `npm run db:check-auth` — `status: ok`;
- `npm run db:check` — `status: ok`;
- `npm run db:check-rls` — 12/12 PASS;
- для `planner_auth` доступны ровно четыре функции: проверка учётных данных, создание, проверка и отзыв собственной сессии;
- массовый отзыв всех сессий доступен только владельцу базы данных;
- прямой доступ ролей `planner_api` и `planner_auth` к `auth.users` и `auth.app_sessions` запрещён;
- проверки SSL, идентичности ролей, отсутствия SUPERUSER/BYPASSRLS, CREATE и неожиданных default privileges пройдены.

## Результаты этапа: серверный сервис PostgreSQL-сессий

Интеграционная проверка `server/auth/sessions.mjs` на PostgreSQL Timeweb успешно завершена:

- администратор — 11/11 PASS;
- тренер — 11/11 PASS;
- создание, повторная валидация и отзыв сессий работают;
- отозванные и неизвестные токены отклоняются;
- существующие пароли администратора и тренера успешно проверяются;
- временные тестовые данные и сессии очищены.

Дополнительно проверен `C:\Backups\Planner\restore_permissions_v3.sql`:

- `SECURITY ASSERTIONS: OK`;
- `COMMIT` выполнен;
- exit code: `0`;
- последующие `db:check-auth`, `db:check` и `db:check-rls` успешно пройдены.

## Результаты этапа: HTTP-вход через PostgreSQL-сессии

Интеграционная проверка существующего маршрута `POST /api/auth/login` на PostgreSQL Timeweb успешно завершена для двух ролей приложения:

- администратор: 16/16 PASS;
- тренер: 16/16 PASS;
- всего HTTP-проверок: 32/32 PASS.

Подтверждены получение безопасного профиля, установка `HttpOnly` cookie `planner_session`, атрибуты `SameSite=Strict` и `Path=/`, отсутствие `Domain`, корректный срок действия cookie, заголовок `Cache-Control: no-store`, валидация сессии и её отзыв. Токен сессии в JSON-ответ не передаётся.

После проверки значение `AUTH_LOGIN_ENABLED` возвращено в `false`. Интеграционные проверки не изменяли учётные записи, SQL-функции, структуру базы данных или права доступа.

## Результаты этапа 11.2: middleware авторизации и PostgreSQL RLS

Интеграционная проверка middleware авторизации и передачи пользовательского контекста в PostgreSQL RLS успешно завершена на тестовой базе Timeweb:

- администратор: 16/16 PASS;
- тренер: 16/16 PASS;
- всего интеграционных проверок: 32/32 PASS;
- автоматические тесты API: 60/60 PASS.

Подтверждены извлечение токена только из cookie, отклонение недействительных и дублирующихся токенов, невозможность подмены роли и `trainerId` через заголовки, query-параметры и JSON body, корректная работа `requireAuth` и `requireAdmin`, передача доверенного контекста через `withUserTransaction()`, соблюдение RLS-ограничений, очистка контекста после транзакции и прекращение доступа после отзыва сессии.

Ошибка `UNEXPECTED_ALTERNATIVE_ROUTE_STATUS` была вызвана некорректным ожидаемым HTTP-статусом в диагностическом скрипте. Критерий исправлен, проверки подмены разделены на независимые сценарии. Middleware авторизации для устранения ошибки не изменялся.

## Результаты этапа 11.3: текущая авторизованная сессия

Интеграционное тестирование `GET /api/auth/session` на PostgreSQL Timeweb успешно завершено:

- администратор: 26/26 PASS;
- тренер: 26/26 PASS;
- всего HTTP-проверок: 52/52 PASS;
- автоматические тесты API: 65/65 PASS.

Подтверждены восстановление профиля по действующей cookie, полное совпадение JSON-контрактов login и session, повторное получение идентичного профиля, отсутствие токена и внутренних идентификаторов в JSON, отсутствие повторной установки cookie, `Cache-Control: no-store`, а также отклонение отсутствующих, некорректных, неизвестных и отозванных токенов.

## Результаты этапа 11.4: logout и полный жизненный цикл HTTP-сессии

Интеграционное тестирование `POST /api/auth/logout` и полного жизненного цикла HTTP-сессий успешно завершено на PostgreSQL Timeweb:

- администратор: 46/46 PASS;
- тренер: 46/46 PASS;
- всего HTTP-интеграционных проверок: 92/92 PASS;
- автоматические тесты API: 70/70 PASS.

Подтверждены HTTP-вход, восстановление сессии, идемпотентный logout, корректное удаление cookie, отзыв только текущей сессии, независимость нескольких сессий одной учётной записи, прекращение доступа после logout, игнорирование альтернативных источников токена, безопасные атрибуты cookie и `Cache-Control: no-store`.

Обработка ошибок PostgreSQL при logout подтверждена mock-тестами. Реальные сбои базы данных намеренно не моделировались.

## Этап 11.5.1: login rate limiting

Реализован локальный in-memory limiter для `POST /api/auth/login`.

Архитектура и рабочие лимиты:

- 50 login-запросов с одного IP за 15 минут;
- 5 неудачных проверок для одного нормализованного логина за 15 минут;
- суммарно не более 10000 записей IP и login-хранилища;
- резервирование попытки выполняется синхронно до обращения к PostgreSQL;
- параллельные проверки учитываются через `inFlight`;
- успешная проверка сбрасывает только счётчик неудач логина, IP-счётчик сохраняется;
- ошибки PostgreSQL не считаются неверными паролями;
- просроченные записи очищаются без таймеров, активные резервирования не удаляются;
- `session` и `logout` не используют login rate limiter.

При превышении ограничения возвращаются HTTP 429, общий JSON-ответ, `Retry-After` и `Cache-Control: no-store`. Токены, пароли, cookie, IP-адреса и логины в диагностические сообщения не включаются.

В диагностическом скрипте использовались отдельные тестовые экземпляры limiter:

- IP limit: 10;
- login failures: 3;
- window: 30000 ms;
- max entries: 10000.

Результаты проверки:

- автоматические тесты API: 86/86 PASS;
- интеграционные проверки администратора: 32/32 PASS;
- интеграционные проверки тренера: 32/32 PASS;
- всего интеграционных сценариев: 64/64 PASS;
- failed: 0;
- skipped: 0;
- заблокированные запросы обрабатывались за 3–7 ms без вызова `createSession()`;
- HTTP-статусы и ожидаемое количество вызовов credential-сервиса совпали с фактическими.

Исправленные дефекты:

- генератор синтетических логинов ограничен допустимым форматом и длиной;
- штатная `LoginRateLimitError` больше не журналируется как `LOGIN_INTERNAL_ERROR`;
- добавлена обработка CR/LF между интерактивными вводами в Windows;
- зависимые сценарии диагностического скрипта получают `SKIP`, а наличие `SKIP` делает общий результат неуспешным;
- для интеграционного теста использовано окно 30000 ms, чтобы серия реальных SQL-запросов не пересекала границу окна.

Ограничения:

- счётчики хранятся в памяти одного процесса;
- счётчики сбрасываются при перезапуске процесса;
- между экземплярами приложения нет синхронизации;
- перед промышленным запуском необходимо отдельно проверить определение реального IP за прокси Timeweb и только после этого согласовать настройку `trust proxy`.
