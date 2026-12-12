begin;

-- Browser clients keep the existing admin-only editor policy. The transfer
-- RPC runs as its table owner and remains responsible for changing holders.
revoke insert, update on public.tools from authenticated;
revoke insert (holder_id, created_at), update (holder_id, created_at)
  on public.tools from authenticated;
grant insert (
  name, manufacturer, model, serial_number, serial_note, category, photo_path,
  label_photo_path, condition, registration_status, purchase_date, warranty_until,
  service_due, notes
), update (
  name, manufacturer, model, serial_number, serial_note, category, photo_path,
  label_photo_path, condition, registration_status, purchase_date, warranty_until,
  service_due, notes
) on public.tools to authenticated;

create schema vekont_private;
revoke all on schema vekont_private from public, anon, authenticated, service_role;
grant usage on schema vekont_private to authenticated;

-- Inherit the same SELECT policies as authenticated, but do not grant the
-- reader role to client roles. The function owner must remain subject to RLS.
create role vekont_history_reader nologin inherit nobypassrls;
grant authenticated to vekont_history_reader with set false;
grant vekont_history_reader to current_user with inherit true, set true;
grant usage, create on schema vekont_private to vekont_history_reader;

-- Resolve names only after the history reader has selected visible rows.
-- Client roles cannot execute this lookup or assume the reader role.
create function vekont_private.resolve_history_names(p_employee_ids uuid[])
returns table (id uuid, name text)
language sql stable security definer
set search_path = ''
as $$
  select e.id, e.name from public.employees e where e.id = any(p_employee_ids);
$$;

revoke all on function vekont_private.resolve_history_names(uuid[]) from public, anon, authenticated, service_role;
grant execute on function vekont_private.resolve_history_names(uuid[]) to vekont_history_reader;

create function vekont_private.tool_history_participants(p_tool_id uuid)
returns table (id uuid, name text)
language sql stable security definer
set search_path = ''
set row_security = on
as $$
  with visible_tool as (
    select t.id from public.tools t
    where t.id = p_tool_id
      and exists (
        select 1 from public.employees me where me.user_id = auth.uid() and me.active
      )
  ), visible_history as materialized (
    select h.employee_id, h.details
    from public.tool_history h
    join visible_tool t on t.id = h.tool_id
  ), participants(employee_id) as (
    select h.employee_id from visible_history h
    union
    select case when pg_input_is_valid(endpoint.id, 'uuid') then endpoint.id::uuid end
    from visible_history h
    cross join lateral (values (h.details->>'from'), (h.details->>'to')) endpoint(id)
    union
    select s.employee_id from public.tool_service_events s
    join visible_tool t on t.id = s.tool_id
  )
  select n.id, n.name
  from vekont_private.resolve_history_names(
    array(select p.employee_id from participants p where p.employee_id is not null)
  ) n;
$$;

alter function vekont_private.tool_history_participants(uuid) owner to vekont_history_reader;
revoke create on schema vekont_private from vekont_history_reader;

revoke all on function vekont_private.tool_history_participants(uuid) from public, anon, authenticated, service_role;
grant execute on function vekont_private.tool_history_participants(uuid) to authenticated;

create function public.get_tool_history_participants(p_tool_id uuid)
returns table (id uuid, name text)
language sql stable security invoker
set search_path = ''
as $$
  select p.id, p.name
  from public.tools t
  cross join lateral vekont_private.tool_history_participants(t.id) p
  where t.id = p_tool_id;
$$;

revoke all on function public.get_tool_history_participants(uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_tool_history_participants(uuid) to authenticated;

commit;
