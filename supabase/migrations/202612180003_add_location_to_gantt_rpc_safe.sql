-- Add admin event locations to Gantt without replacing the existing RPC.
-- The original list_gantt_activities function remains unchanged.

create function public.list_gantt_activities_with_location(p_from text, p_to text)
returns table (
  id bigint,
  trainer_id bigint,
  approval_status text,
  event_group_id uuid,
  project_type_id bigint,
  project_main_id bigint,
  project_sub text,
  role_id bigint,
  activity_type_id bigint,
  delivery_format_id bigint,
  recurrence_type_id bigint,
  start_datetime timestamptz,
  end_datetime timestamptz,
  start_date date,
  end_date date,
  source_type text,
  source_schedule_key text,
  source_event_key text,
  is_duplicate boolean,
  task_desc text,
  comments text,
  project_name text,
  project_color text,
  trainer_full_name text,
  activity_type_name text,
  delivery_format_name text,
  location_name text,
  role_name text,
  project_type_name text,
  recurrence_type_name text
)
language sql
stable
security definer
set search_path = public, auth
as $$
  select
    activity.id,
    activity.trainer_id,
    activity.approval_status,
    activity.event_group_id,
    activity.project_type_id,
    activity.project_main_id,
    activity.project_sub,
    activity.role_id,
    activity.activity_type_id,
    activity.delivery_format_id,
    activity.recurrence_type_id,
    activity.start_datetime,
    activity.end_datetime,
    activity.start_date,
    activity.end_date,
    activity.source_type,
    activity.source_schedule_key,
    activity.source_event_key,
    activity.is_duplicate,
    activity.task_desc,
    activity.comments,
    activity.project_name,
    activity.project_color,
    activity.trainer_full_name,
    activity.activity_type_name,
    activity.delivery_format_name,
    location.name as location_name,
    activity.role_name,
    activity.project_type_name,
    activity.recurrence_type_name
  from public.list_gantt_activities(p_from, p_to) activity
  left join public.admin_calendar_events event
    on event.id::text = activity.source_event_key
   and activity.source_type = 'admin_calendar_event'
  left join public.locations location
    on location.id = event.location_id;
$$;

comment on function public.list_gantt_activities_with_location(text, text) is
  'Returns Gantt rows from list_gantt_activities with admin event locations.';

revoke all on function public.list_gantt_activities_with_location(text, text)
from public, anon;

grant execute on function public.list_gantt_activities_with_location(text, text)
to authenticated;

notify pgrst, 'reload schema';
