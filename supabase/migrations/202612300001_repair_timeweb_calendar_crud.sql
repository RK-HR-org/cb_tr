-- Timeweb/PostgreSQL repair for the administrator calendar.
-- The functions are intentionally idempotent and do not rewrite existing rows.

create or replace function public.delete_admin_calendar_events(p_event_ids bigint[])
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted integer;
begin
  if not public.is_admin() then
    raise exception 'Admin access required';
  end if;

  -- Remove generated trainer activities before assignments. The explicit
  -- assignment delete below keeps the operation independent of FK cascades.
  delete from public.trainer_projects trainer_project
  using public.admin_calendar_event_trainers assignment
  where assignment.event_id = any(coalesce(p_event_ids, '{}'::bigint[]))
    and assignment.trainer_project_id = trainer_project.id;

  delete from public.admin_calendar_event_trainers
  where event_id = any(coalesce(p_event_ids, '{}'::bigint[]));

  delete from public.admin_calendar_events
  where id = any(coalesce(p_event_ids, '{}'::bigint[]));
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

create or replace function public.delete_admin_calendar_event_future_series(
  p_event_id bigint, p_now timestamptz default now()
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_series_id uuid;
  v_event_ids bigint[];
begin
  if not public.is_admin() then
    raise exception 'Admin access required';
  end if;

  select series_id into v_series_id
  from public.admin_calendar_events
  where id = p_event_id;

  if v_series_id is null then return 0; end if;

  select coalesce(array_agg(id order by occurrence_index), '{}'::bigint[])
    into v_event_ids
  from public.admin_calendar_events
  where series_id = v_series_id
    and ((start_datetime is not null and start_datetime >= p_now)
      or (start_date is not null and start_date >= (p_now at time zone 'Europe/Moscow')::date));

  return public.delete_admin_calendar_events(v_event_ids);
end;
$$;

grant execute on function public.delete_admin_calendar_events(bigint[]) to authenticated;
grant execute on function public.delete_admin_calendar_event_future_series(bigint, timestamptz) to authenticated;
